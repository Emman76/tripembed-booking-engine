import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';
import { deerFlowPlanner, type TravelPlan } from '../src/travel-planner.ts';

test('planner flag gates routes and grounds a multi-region itinerary in sources and catalogue availability', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'travel-planner-'));
  const integrations = new IntegrationSettings(directory);
  const calendar = new MockCalendar();
  const sheets = new MockSheets();
  const engine = new BookingEngine(calendar, { clock: () => Date.parse('2030-01-30T00:00:00Z') });
  await engine.refresh(sheets);
  const hotel = { kind: 'hotel', name: 'Sample hotel', details: 'Near the harbor', source: 'https://hotel.example.com/' };
  const ferry = { kind: 'transport', mode: 'ferry', name: 'Sample ferry', details: 'Bali to Lombok', source: 'https://ferry.example.com/route' };
  const research = {
    stops: [
      { place: 'Bali', date: '2030-02-02', items: [{ kind: 'tour', tour_id: 'T001' }, { kind: 'tour', tour_id: 'unknown' }] },
      { place: 'Lombok', date: '2030-02-03', items: [hotel, { ...ferry, kind: 'ferry' }, { kind: 'hotel' },
        { ...hotel, source: 'https://invented.example.com/' }] },
      ...Array.from({ length: 13 }, () => ({ place: 'Lombok', date: '2030-02-03', items: [] })),
    ],
    gaps: [],
  };
  let requests = 0;
  let logins = 0;
  let shouldClarify = true;
  let brokenStream = false;
  let stopNextRun = false;
  const planner = deerFlowPlanner('http://deerflow.test', { username: 'planner@example.com', password: 'test-password' }, async (url, init) => {
    if (url === 'http://deerflow.test/api/v1/auth/login/local') {
      logins++;
      assert.equal(String(init?.body), 'username=planner%40example.com&password=test-password');
      const headers = new Headers();
      headers.append('Set-Cookie', 'access_token=test-token; Path=/; HttpOnly');
      headers.append('Set-Cookie', 'csrf_token=test-csrf; Path=/');
      return Response.json({ expires_in: 3600, needs_setup: false }, { headers });
    }
    requests++;
    assert.equal(new Headers(init?.headers).get('Cookie'), 'access_token=test-token; csrf_token=test-csrf');
    assert.equal(new Headers(init?.headers).get('X-CSRF-Token'), 'test-csrf');
    if (url === 'http://deerflow.test/api/langgraph/threads') {
      return Response.json({ thread_id: 'trip-1' });
    }
    assert.equal(url, 'http://deerflow.test/api/langgraph/threads/trip-1/runs/stream');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.assistant_id, 'lead_agent');
    assert.equal(body.on_disconnect, 'cancel');
    assert.match(body.input.messages[0].content, /Rice Terrace Walk|reasonable assumptions|evidence already collected/);
    assert.doesNotMatch(body.input.messages[0].content, /guide@example/);
    const messages = shouldClarify ? [
      { type: 'tool', name: 'ask_clarification', content: 'Which tour should I use?' },
    ] : [
      { type: 'tool', name: 'web_search', content: JSON.stringify([{ url: ferry.source }]) },
      { type: 'ai', name: null, content: '', tool_calls: [
        { id: 'hotel-fetch', name: 'web_fetch', args: { url: hotel.source } },
      ] },
      { type: 'tool', name: 'web_fetch', tool_call_id: 'hotel-fetch', content: 'Sample hotel near the harbor' },
      { type: 'ai', name: null, content: 'Here is the itinerary.\n\n' + JSON.stringify(research) },
    ];
    shouldClarify = false;
    const failure = stopNextRun ? 'event: error\r\ndata: {"name":"GraphRecursionError"}\r\n\r\n' : '';
    if (stopNextRun) messages.pop();
    stopNextRun = false;
    const data = 'event: values\r\ndata: ' + JSON.stringify({ messages }) + '\r\n\r\n' +
      failure + (brokenStream ? '' : 'event: end\r\ndata: null\r\n\r\n');
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(data.slice(0, 15)));
        controller.enqueue(encoder.encode(data.slice(15)));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const app = createApp(engine, undefined, false, {
    token: 'agency-admin', identities: [{ token: 'agency-operator', role: 'operator', actor: 'operator' }],
    integrations, plannerConfigured: true, mode: 'mock', sheets, identity: async () => 'test',
    calendarAccess: async () => ({ readable: true, writable: true }),
  }, undefined, undefined, { planner, plannerEnabled: () => integrations.plannerEnabled() });
  t.after(async () => {
    await app.close();
    engine.close();
    calendar.close();
    for (const name of ['integration-settings.enc', 'integration-settings.key', 'integration-settings.enc.tmp']) {
      rmSync(join(directory, name), { force: true });
    }
    rmdirSync(directory);
  });
  const toggle = (enabled: boolean, role = 'admin') => app.inject({
    method: 'PUT', url: '/api/v1/admin/integration-settings/planner',
    headers: { Authorization: 'Bearer agency-' + role }, payload: { enabled },
  });
  const session = (await app.inject({ method: 'POST', url: '/api/v1/sessions' })).json().id;
  const plan = (extra = {}) => app.inject({
    method: 'POST', url: '/api/v1/travel-plan', headers: { Authorization: 'Bearer ' + session },
    payload: { origin: 'Bali', destinations: ['Bali', 'Lombok'], start: '2030-02-02', end: '2030-02-04',
      travelers: 3, preferences: '', ...extra },
  });
  const available = async () => (await app.inject({ url: '/api/v1/widget-config' })).json().plannerEnabled;

  assert.equal(await available(), false);
  assert.equal((await app.inject({ url: '/plan' })).headers.location, '/book');
  assert.equal((await plan()).statusCode, 404);
  assert.equal(requests, 0);
  assert.equal(logins, 0);
  assert.equal((await toggle(true, 'operator')).statusCode, 403);
  assert.equal((await toggle(true)).statusCode, 200);
  assert.equal(new IntegrationSettings(directory).plannerEnabled(), true);
  assert.equal(await available(), true);
  assert.equal((await plan({ preferences: 'Email me at traveler@example.com' })).statusCode, 400);
  assert.equal(requests, 0);

  const response = await plan();
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json<TravelPlan>();
  assert.deepEqual(result.stops.map(stop => stop.place), ['Bali', 'Lombok']);
  assert.deepEqual(result.stops[0].items, [
    { kind: 'tour', tour_id: 'T001', name: 'Rice Terrace Walk', guide_language: 'English', availability: 'available' },
  ]);
  assert.deepEqual(result.stops[1].items, [hotel, ferry]);
  assert.match(result.gaps[0], /no source link/);
  assert.match(result.gaps[1], /missing details/);
  stopNextRun = true;
  const recovered = await planner(engine, { origin: 'Bali', destinations: ['Bali', 'Lombok'], start: '2030-02-02',
    end: '2030-02-04', travelers: 3, preferences: '' }, new AbortController().signal);
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.stops)), result.stops);
  assert.equal(requests, 6);
  brokenStream = true;
  assert.equal((await plan()).statusCode, 503);
  assert.equal(requests, 8);

  assert.equal((await toggle(false)).statusCode, 200);
  assert.equal(new IntegrationSettings(directory).plannerEnabled(), false);
  assert.equal(await available(), false);
  assert.equal((await plan()).statusCode, 404);
  assert.equal(requests, 8);
  assert.equal(logins, 1);
});
