import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sampleSheetRanges } from '../scripts/sample-sheets.ts';
import { BookingEngine } from '../src/engine.ts';
import { AgencyBookingCalendar, GoogleAccountOAuth } from '../src/google-agency.ts';
import { GoogleCalendar } from '../src/google-calendar.ts';
import { decodeSheets, type GoogleRequest } from '../src/google-sheets.ts';
import { createApp } from '../src/http.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

test('one agency calendar holds and confirms one private event and invites both staff together', async t => {
  type Event = {
    id: string; status: string; summary?: string; description?: string; visibility?: string;
    extendedProperties: { private: Record<string, string> }; attendees?: { email: string }[];
  };
  const events = new Map<string, Event>();
  const invites: string[][] = [];
  const cancellations: string[] = [];
  const request: GoogleRequest = async <T>(address: string, options?: Parameters<GoogleRequest>[1]) => {
    const url = new URL(address);
    assert.ok(url.pathname.startsWith('/calendar/v3/calendars/primary/events'));
    const id = url.pathname.split('/').at(-1)!;
    if (options?.method === 'POST') {
      const event = options.data as Event;
      if (events.has(event.id)) throw { status: 409 };
      events.set(event.id, event);
    } else if (options?.method === 'PATCH') {
      const event = events.get(id)!;
      Object.assign(event, options.data);
      if (url.searchParams.get('sendUpdates') === 'all') invites.push(event.attendees!.map(attendee => attendee.email));
    } else if (options?.method === 'DELETE') {
      if (url.searchParams.get('sendUpdates') === 'all') cancellations.push(id);
      events.delete(id);
    } else if (id === 'events') {
      const [key, value] = (url.searchParams.get('privateExtendedProperty') ?? '=').split('=');
      return { timeZone: 'UTC', accessRole: 'owner',
        items: [...events.values()].filter(event => !key || event.extendedProperties.private[key] === value) } as T;
    } else {
      const event = events.get(id);
      if (!event) throw { response: { status: 404 } };
      return { ...event, etag: 'version', organizer: { email: 'agency@example.test' } } as T;
    }
    return {} as T;
  };
  const provider: GoogleRequest = async <T>(address: string, options?: Parameters<GoogleRequest>[1]) => {
    try { return await request<T>(address, options); }
    catch (error) {
      if (error && typeof error === 'object' && 'status' in error) throw { response: { status: error.status } };
      throw error;
    }
  };
  const clock = Date.parse('2030-01-30T00:00:00Z');
  const engine = new BookingEngine(new AgencyBookingCalendar(new GoogleCalendar(provider), 'primary'), { clock: () => clock });
  t.after(() => engine.close());
  const ranges = sampleSheetRanges();
  for (const { values } of ranges.filter(range => /^(Drivers|Guides)!/.test(range.range))) {
    const index = values![0].indexOf('calendar_id');
    for (const row of values!) row.splice(index, 1);
  }
  const catalogue = decodeSheets(ranges, true);
  assert.deepEqual(catalogue.resources.map(resource => resource.calendar_id), ['driver:D001', 'guide:G001']);
  await engine.refresh({ loadCatalogue: async () => catalogue });
  const quote = await engine.createQuote({ tour_id: 'T001', departure: '2030-01-31T00:00:00Z', guest_count: 2, guide_language: 'English' });
  const booking = await engine.accept(quote.quote_token,
    { name: 'Test Guest', email: 'guest@example.test', mobile: '+12025550143', pickup: 'Hotel & lobby' });
  await engine.runJobs();
  assert.equal(events.size, 1);
  assert.equal(invites.length, 0);
  const provisional = [...events.values()][0];
  assert.equal(provisional.status, 'tentative');
  assert.equal(provisional.visibility, 'private');
  assert.match(provisional.summary!, /^Provisional \| .*Rice Terrace Walk/);
  assert.match(provisional.description!, /Tour: Rice Terrace Walk/);
  assert.match(provisional.description!, /Customer: Test Guest/);
  assert.match(provisional.description!, /Email: guest@example\.test/);
  assert.match(provisional.description!, /Mobile: \+12025550143/);
  assert.match(provisional.description!, /Pickup: Hotel &amp; lobby/);
  assert.match(provisional.description!, /Assigned driver: driver@example\.test/);
  assert.match(provisional.description!, /Assigned guide: guide@example\.test/);
  assert.equal(provisional.attendees, undefined);

  const originalDescription = provisional.description;
  provisional.summary = 'Provisional tour reservation';
  delete provisional.description;
  delete provisional.visibility;
  await engine.reconcileCalendars();
  assert.equal(provisional.status, 'tentative');
  assert.equal(provisional.description, originalDescription);
  assert.equal(provisional.visibility, 'private');
  assert.equal(provisional.attendees, undefined);
  assert.equal(invites.length, 0);
  const invoice = engine.status(booking.id, booking.booking_token).invoice!;
  engine.recordPayment({ invoice_id: invoice.id, payment_id: 'fixture-payment', amount: invoice.amount, currency: invoice.currency,
    received_at: new Date(clock).toISOString() });
  await engine.runJobs();
  const event = [...events.values()][0];
  assert.equal(event.visibility, 'private');
  assert.match(event.summary!, /Rice Terrace Walk/);
  assert.match(event.description!, /Pickup: Hotel &amp; lobby/);
  assert.match(event.description!, /guest@example\.test/);
  assert.match(event.description!, /\+12025550143/);
  assert.deepEqual(invites, [['driver@example.test', 'guide@example.test']]);
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'CONFIRMED');
  await engine.reschedule(booking.id, '2030-01-31T06:00:00Z', 'tester', 'Later departure');
  await engine.runJobs();
  await engine.runJobs();
  assert.equal(events.size, 1);
  assert.deepEqual(invites, Array(2).fill(['driver@example.test', 'guide@example.test']));
  assert.deepEqual(cancellations, [event.id]);
  engine.cancelBooking(booking.id, 'tester', 'Guest cancelled', true);
  await engine.runJobs();
  assert.equal(events.size, 0);
  assert.equal(cancellations.length, 2);
});

test('admin OAuth binds consent to the initiating browser and uses an encrypted per-agency connection', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'booking-google-oauth-test-'));
  const integrations = new IntegrationSettings(directory);
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar);
  const oauth = new GoogleAccountOAuth('http://127.0.0.1:3050', 'test-client', 'fixture-secret');
  let exchanges = 0;
  const app = createApp(engine, undefined, false, {
    token: 'integration-admin', integrations, mode: 'mock', sheets: new MockSheets(),
    identity: async () => 'mock', calendarAccess: async () => ({ writable: true, readable: true }),
    googleAccountOAuth: { callback: oauth.callback, begin: () => oauth.begin(),
      async finish(code, _attempt, draft) {
        assert.equal(code, 'code');
        exchanges++;
        return { ...draft, email: 'agency@example.test', refreshToken: 'fixture-refresh-value' };
      },
    },
  });
  t.after(async () => {
    await app.close();
    engine.close();
    calendar.close();
    for (const name of ['integration-settings.enc', 'integration-settings.key']) rmSync(join(directory, name), { force: true });
    rmdirSync(directory);
  });
  const api = '/api/v1/admin/integration-settings';
  const headers = { authorization: 'Bearer integration-admin' };
  const request = { method: 'POST' as const, url: api + '/google-account', payload: {
    spreadsheetId: 'test-agency-sheet', calendarId: 'primary',
  } };
  assert.equal((await app.inject(request)).statusCode, 401);
  const begun = await app.inject({ ...request, headers });
  assert.equal(begun.statusCode, 200, begun.body);
  const destination = new URL(begun.json().authorizationUrl);
  assert.equal(destination.hostname, 'accounts.google.com');
  assert.equal(destination.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(destination.searchParams.get('access_type'), 'offline');
  const callback = oauth.callback.pathname + '?code=code&state=' + destination.searchParams.get('state');
  const cookie = String(begun.headers['set-cookie']).split(';')[0];
  assert.equal((await app.inject(callback)).headers.location, '/admin?google=failed');
  assert.equal((await app.inject({ url: callback + 'wrong', headers: { cookie } })).headers.location, '/admin?google=failed');
  assert.equal((await app.inject({ url: callback, headers: { cookie } })).headers.location, '/admin?google=connected');
  assert.equal((await app.inject({ url: callback, headers: { cookie } })).headers.location, '/admin?google=failed');
  assert.equal(exchanges, 1);
  const status = await app.inject({ url: api, headers });
  assert.equal(status.json().googleAccount.email, 'agency@example.test');
  assert.equal(status.json().googleAccount.pendingRestart, true);
  assert.doesNotMatch(status.body, /fixture-refresh-value/);
  assert.equal(new IntegrationSettings(directory).activeGoogleAccount?.calendarId, 'primary');
});

