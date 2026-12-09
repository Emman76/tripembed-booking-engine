import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BookingEngine } from '../src/engine.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';
import { concierge } from '../src/concierge.ts';
import { createApp } from '../src/http.ts';

test('concierge validates catalogue IDs, strips contact patterns, handles outages and enforces a durable budget', async t => {
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar);
  await engine.refresh(new MockSheets());
  t.after(() => { engine.close(); calendar.close(); });
  const session = engine.session();
  const config = { apiKey: 'test', models: ['deepseek/deepseek-v4.1-flash-1017'], monthlyBudget: 3, maxRequestCost: 1 };
  const fake: typeof fetch = async (_url, options) => {
    assert.doesNotMatch(String(options?.body), /private@example\.test/);
    assert.deepEqual(JSON.parse(String(options?.body)).reasoning, { enabled: false });
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      text: 'Available tours', tour_ids: ['T002', 'UNKNOWN'], preferences: { tour_id: 'UNKNOWN', guest_count: 3 },
    }) } }] });
  };
  const result = await concierge(engine, session.id, 'Contact private@example.test and find a trip', config, fake);
  assert.deepEqual(result.tours.map(tour => tour.tour_id), ['T002']);
  assert.deepEqual(result.preferences, { guest_count: 3 });
  const fallback = await concierge(engine, session.id, 'Another trip', config, async () =>
    new Response(null, { status: 503 }));
  assert.match(fallback.text, /Choose a tour/);
  assert.equal(fallback.tours.length, 2);
  assert.equal(engine.connectionChecks().openrouter.status, 'OpenRouter request failed (HTTP 503)');
  const recovered = await concierge(engine, session.id, 'One more trip', config, async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify({
      text: 'You can take this tour.', tour_ids: ['T001'], preferences: null,
    }) } }] }));
  assert.equal(recovered.text, 'You can take this tour.');
  assert.deepEqual(recovered.preferences, { guest_count: 3 });
  assert.equal(engine.connectionChecks().openrouter.status, 'Reply received');
  await assert.rejects(concierge(engine, session.id, 'Over budget', config, fake), { status: 429 });
  assert.ok(engine.listTours().tours.length > 0);
});

test('concierge checks live departures for the requested party and tells past dates from calendar outages', async t => {
  class Calendar extends MockCalendar {
    fail = false;
    checks = 0;
    override async listEngagements(...args: Parameters<MockCalendar['listEngagements']>) {
      this.checks++;
      if (this.fail) throw new Error('calendar offline');
      return super.listEngagements(...args);
    }
  }
  const calendar = new Calendar();
  const engine = new BookingEngine(calendar, { clock: () => Date.parse('2030-01-30T18:00:00Z') });
  await engine.refresh(new MockSheets());
  t.after(() => { engine.close(); calendar.close(); });
  const session = engine.session();
  engine.updateSession(session.id, { guest_count: 2 });
  const config = { apiKey: 'test', models: ['fake'], monthlyBudget: 10, maxRequestCost: 1 };
  const lookup = (date: string, count?: number, id = session.id) => {
    const adapter: typeof fetch = async (_url, options) => {
      const payload = JSON.parse(String(options?.body));
      const prompt = JSON.parse(payload.messages[1].content);
      assert.equal(prompt.today, '2030-01-31');
      assert.match(prompt.message, /\d{4}-\d{2}-\d{2}/);
      assert.equal(prompt.tours[0].itinerary[0].activity, 'Guided walk');
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        text: 'Unverified wording from the model', tour_ids: ['T001'],
        preferences: count ? { guest_count: count, guide_language: 'English' } : undefined,
        availability: { date, tour_id: 'T001' },
      }) } }] });
    };
    return concierge(engine, id, 'Rice Terrace Walk on ' + date, config, adapter);
  };
  const hold = (id: string, hour: string) => {
    const start = Date.parse('2030-02-01T' + hour + ':00:00Z');
    return calendar.createProvisional('mock-driver', { id, start, end: start + 60_000 });
  };
  await hold('morning-busy', '00');
  const available = await lookup('2030-02-01', 4);
  assert.equal(available.text, '');
  assert.equal(available.preferences.guest_count, 4);
  assert.equal(available.preferences.date_requested, '2030-02-01');
  assert.deepEqual(available.availability, {
    date: '2030-02-01', timezone: 'Asia/Makassar', guest_count: 4, status: 'checked',
    results: [{ tour_id: 'T001', guide_language: 'English', status: 'available', departures: ['2030-02-01T06:00:00.000Z'] }],
  });
  await hold('afternoon-busy', '06');
  assert.equal((await lookup('2030-02-01')).availability?.results[0]?.status, 'unavailable');
  calendar.fail = true;
  assert.equal((await lookup('2030-02-02')).availability?.results[0]?.status, 'unverified');
  const before = calendar.checks;
  assert.equal((await lookup('2025-01-05')).availability?.status, 'past');
  assert.equal((await lookup('2030-02-03', undefined, engine.session().id)).availability?.status, 'needsParty');
  assert.equal(calendar.checks, before);
});

test('public concierge and checkout routes throttle repeated same-client requests', async t => {
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar);
  await engine.refresh(new MockSheets());
  const app = createApp(engine, undefined, false, undefined, undefined, undefined, {});
  t.after(async () => { await app.close(); engine.close(); calendar.close(); });
  const session = engine.session();
  const request = { method: 'POST' as const, url: '/api/v1/session/chat',
    headers: { authorization: 'Bearer ' + session.id }, payload: { message: 'What tours are there?' } };
  for (let index = 0; index < 12; index++) assert.equal((await app.inject(request)).statusCode, 200);
  assert.equal((await app.inject(request)).statusCode, 429);
  const checkout = { method: 'POST' as const, url: '/api/v1/bookings', payload: { accepted: true,
    customer: { name: 'Guest', email: 'guest@example.test', mobile: '+12025550143' } } };
  for (let index = 0; index < 100; index++) assert.equal((await app.inject(checkout)).statusCode, 401);
  assert.equal((await app.inject(checkout)).statusCode, 429);
});
