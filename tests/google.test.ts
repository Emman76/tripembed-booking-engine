import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { sampleSheetRanges } from '../scripts/sample-sheets.ts';
import { BookingEngine } from '../src/engine.ts';
import { validateCatalogue } from '../src/catalogue.ts';
import { defaultAppearance } from '../src/appearance.ts';
import { GoogleCalendar } from '../src/google-calendar.ts';
import { GoogleMcp } from '../src/google-mcp.ts';
import { googleTools } from '../src/google-mcp-tools.ts';
import { decodeSheets, GoogleSheets, type GoogleRequest } from '../src/google-sheets.ts';
import { createApp } from '../src/http.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

const span = { start: Date.parse('2030-01-30T00:00:00Z'), end: Date.parse('2030-02-02T00:00:00Z') };

test('Sheets normalizes duty windows, dates, booleans and roster', () => {
  const values = sampleSheetRanges();
  const decoded = decodeSheets(values);
  assert.equal(decoded.tours[1].policy_id, 'P002');
  assert.equal(decoded.resources[1].roster[0].start_minute, 420);
  assert.equal(decoded.resources.find(resource => resource.role === 'driver')?.email, 'driver@example.test');
  assert.equal(decoded.resources.find(resource => resource.role === 'guide')?.email, 'guide@example.test');
  assert.equal(decoded.duty.length, 4);
  assert.equal(decodeSheets(values).revision, decoded.revision);
  values.find(value => value.range === 'Tours!A1')!.values![1][4] = 'true';
  assert.throws(() => decodeSheets(values), /Expected a checkbox/);
});

test('Sheets loads optional driver and guide unavailable dates and rejects invalid periods', () => {
  const ranges = sampleSheetRanges();
  const drivers = ranges.find(value => value.range === 'Drivers!A1')!.values!;
  const guides = ranges.find(value => value.range === 'Guides!A1')!.values!;
  const driverColumn = drivers[0].indexOf('unavailable');
  const guideColumn = guides[0].indexOf('unavailable');
  drivers[1][driverColumn] = '2030-01-31, 2030-02-04..2030-02-06';
  guides[1][guideColumn] = '2030-02-01;\n2030-02-28';
  const { resources } = validateCatalogue(decodeSheets(ranges));
  assert.deepEqual(resources[0].unavailable, [
    { from: '2030-01-31', through: '2030-01-31' }, { from: '2030-02-04', through: '2030-02-06' },
  ]);
  assert.deepEqual(resources[1].unavailable?.map(period => period.from), ['2030-02-01', '2030-02-28']);
  for (const dates of ['2030-02-30', '2030-02-03..2030-02-01']) {
    guides[1][guideColumn] = dates;
    assert.throws(() => validateCatalogue(decodeSheets(ranges)), /Invalid unavailable date range for G001/);
  }
  guides[1][guideColumn] = 47515;
  assert.throws(() => decodeSheets(ranges), /Use plain text in unavailable for G001/);
  for (const rows of [drivers, guides]) for (const row of rows) row.pop();
  assert.ok(decodeSheets(ranges).resources.every(resource => resource.unavailable === undefined));
});

test('Sheets reads optional Chinese and Korean translations without changing original catalogue text', () => {
  const values = sampleSheetRanges();
  const tours = values.find(value => value.range === 'Tours!A1')!.values!;
  tours[0].push('name_zh_hans', 'description_zh_hant');
  tours[1].push('梯田徒步', '跟隨導遊漫步梯田');
  const policies = values.find(value => value.range === 'Policies!A1')!.values!;
  policies[0].push('terms_ko');
  policies[1].push('예약금으로 출발 일정이 확보됩니다.');
  const catalogue = decodeSheets(values);
  assert.equal(catalogue.tours[0].name, 'Rice Terrace Walk');
  assert.equal(catalogue.tours[0].nameTranslations?.['zh-Hans'], '梯田徒步');
  assert.equal(catalogue.tours[0].descriptionTranslations?.['zh-Hant'], '跟隨導遊漫步梯田');
  assert.equal(catalogue.policies[0].termsTranslations?.ko, '예약금으로 출발 일정이 확보됩니다.');
});

test('Calendar paginates, normalizes all-day events and fails closed on missing write permission', async () => {
  const request: GoogleRequest = async <T>(value: string) => {
    const url = new URL(value);
    assert.equal(url.searchParams.get('singleEvents'), 'true');
    const common = { accessRole: 'writer', timeZone: 'Asia/Makassar' };
    if (url.searchParams.get('pageToken') === 'p2') return { ...common, items: [
      { id: 'transparent', transparency: 'transparent' }, { id: 'cancelled', status: 'cancelled' },
    ] } as T;
    return { ...common, nextPageToken: 'p2',
      items: [{ id: 'leave', start: { date: '2030-01-31' }, end: { date: '2030-02-01' } }] } as T;
  };
  assert.deepEqual(await new GoogleCalendar(request).listEngagements('calendar', span), [{
    id: 'leave', start: Date.parse('2030-01-30T16:00:00Z'), end: Date.parse('2030-01-31T16:00:00Z'),
  }]);
  const readOnly = new GoogleCalendar(async <T>() => ({ accessRole: 'reader', timeZone: 'UTC' }) as T);
  assert.deepEqual(await readOnly.connection('calendar'), { readable: true, writable: false });
  await assert.rejects(readOnly.listEngagements('calendar', span), /write permission/);
});

test('Calendar splits FreeBusy batches and preserves individual access failures', async () => {
  const calls: number[] = [];
  const request: GoogleRequest = async <T>(_url: string, options?: Parameters<GoogleRequest>[1]) => {
    const { items, timeMin, timeMax } = options?.data as { items: { id: string }[]; timeMin: string; timeMax: string };
    assert.equal(Date.parse(timeMin), span.start);
    assert.equal(Date.parse(timeMax), span.end);
    calls.push(items.length);
    return { calendars: Object.fromEntries(items.map(({ id }) => [id, id === 'r50'
      ? { errors: [{ reason: 'notFound' }] } : { busy: [] }])) } as T;
  };
  const result = await new GoogleCalendar(request).freeBusy(Array.from({ length: 51 }, (_, i) => 'r' + i), span);
  assert.deepEqual(calls, [50, 1]);
  assert.deepEqual(result.r49, []);
  assert.equal(result.r50, null);
});

test('Google Calendar sends authenticated attendee updates once and notifies guests on cancellation', async () => {
  const calls: string[] = [];
  const attendees = [{ email: 'scheduler@example.test', responseStatus: 'accepted' }];
  let status = 'tentative';
  const request: GoogleRequest = async <T>(value: string, options?: Parameters<GoogleRequest>[1]) => {
    const url = new URL(value);
    if (options?.method) {
      assert.equal(options.headers?.['If-Match'], 'fixture-etag');
      assert.equal(url.searchParams.get('sendUpdates'), 'all');
      calls.push(options.method);
      if (options.method === 'PATCH') {
        const updated = (JSON.parse(JSON.stringify(options.data)) as {
          attendees: { email: string; responseStatus?: string }[];
        }).attendees;
        assert.deepEqual(updated, [...attendees, { email: 'driver@example.test' }]);
        attendees.splice(0, attendees.length, ...updated.map(item => ({ email: item.email, responseStatus: item.responseStatus ?? 'needsAction' })));
      }
      return {} as T;
    }
    return { id: 'fixture', etag: 'fixture-etag', status, attendees,
      start: { dateTime: new Date(span.start).toISOString() }, end: { dateTime: new Date(span.end).toISOString() },
      organizer: { email: 'calendar@example.test' },
      extendedProperties: { private: { source: 'travel-booking-engine', booking_status: 'CONFIRMED' } },
    } as T;
  };
  const calendar = new GoogleCalendar(request);
  await assert.rejects(calendar.invite('booking-calendar', 'fixture', span, 'driver@example.test'), { status: 409 });
  status = 'confirmed';
  await calendar.invite('booking-calendar', 'fixture', span, 'driver@example.test');
  await calendar.invite('booking-calendar', 'fixture', span, 'Driver@example.test');
  await calendar.cancel('booking-calendar', 'fixture');
  assert.deepEqual(calls, ['PATCH', 'DELETE']);
});

test('Calendar retries a revoked sync cursor with a full paginated refresh', async () => {
  const requests: string[] = [];
  const request: GoogleRequest = async <T>(value: string) => {
    const url = new URL(value);
    const token = url.searchParams.get('syncToken') ?? '';
    const page = url.searchParams.get('pageToken') ?? '';
    requests.push(token || page || 'full');
    if (token === 'revoked') throw { response: { status: 410 } };
    if (token === 'fresh') return { accessRole: 'writer', items: [], nextSyncToken: 'still-fresh' } as T;
    if (!page) return { accessRole: 'writer', items: [{ id: 'deleted' }], nextPageToken: 'page-2' } as T;
    return { accessRole: 'writer', nextSyncToken: 'fresh' } as T;
  };
  const calendar = new GoogleCalendar(request);
  assert.deepEqual(await calendar.changes('resource', 'revoked'), { changed: true, token: 'fresh' });
  assert.deepEqual(await calendar.changes('resource', 'fresh'), { changed: false, token: 'still-fresh' });
  assert.deepEqual(requests, ['revoked', 'full', 'page-2', 'fresh']);
});

test('MCP client round-trips Google contracts over a private transport', async t => {
  let calendarUpdates = 0;
  const request: GoogleRequest = async <T>(url: string, options?: Parameters<GoogleRequest>[1]) => {
    if (url.startsWith('https://sheets.googleapis.com/')) return { valueRanges: sampleSheetRanges() } as T;
    if (options?.method === 'PATCH') {
      assert.equal(new URL(url).searchParams.get('sendUpdates'), 'all');
      assert.deepEqual(options.data, { attendees: [{ email: 'guide@example.test' }] });
      calendarUpdates++;
      return {} as T;
    }
    if (url.endsWith('/fixture')) return { id: 'fixture', etag: 'mcp-etag', status: 'confirmed',
      start: { dateTime: new Date(span.start).toISOString() }, end: { dateTime: new Date(span.end).toISOString() },
      extendedProperties: { private: { source: 'travel-booking-engine', booking_status: 'CONFIRMED' } },
    } as T;
    return { accessRole: 'writer', timeZone: 'UTC' } as T;
  };
  const server = googleTools(new GoogleSheets(request, 'sample'), new GoogleCalendar(request), 'service@example.test', true);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  assert.equal(new GoogleMcp(client).invite, undefined);
  const adapter = new GoogleMcp(client, true);
  assert.equal(await adapter.identity(), 'service@example.test');
  assert.equal((await adapter.loadCatalogue()).tours[0].tour_id, 'T001');
  assert.deepEqual(await adapter.connection('calendar'), { readable: true, writable: true });
  assert.deepEqual(await adapter.listEngagements('calendar', span), []);
  await adapter.invite!('calendar', 'fixture', span, 'guide@example.test');
  assert.equal(calendarUpdates, 1);
});

test('admin actions require authentication, are audited and preserve the valid snapshot on failure', async t => {
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar);
  const sheets = new MockSheets();
  await engine.refresh(sheets);
  const app = createApp(engine, undefined, false, {
    token: 'test-admin-token', actor: 'jane', mode: 'mock', sheets, identity: async () => 'mock',
    identities: [{ token: 'readonly-token', actor: 'viewer', role: 'observer' }, { token: 'ops-token', actor: 'ops', role: 'operator' }],
    calendarAccess: async id => ({ readable: true, writable: id === 'mock-driver' }),
  });
  t.after(async () => { await app.close(); engine.close(); calendar.close(); });
  const origin = '/api/v1/admin/integrations';
  const headers = { authorization: 'Bearer test-admin-token' };
  const appearance = { ...defaultAppearance, headings: { en: 'Island trips', id: 'Tur pulau' } };
  const save = { method: 'PUT' as const, url: '/api/v1/admin/appearance', payload: appearance };
  assert.equal((await app.inject(save)).statusCode, 401);
  assert.equal((await app.inject({ ...save, headers: { authorization: 'Bearer ops-token' } })).statusCode, 403);
  assert.equal((await app.inject({ ...save, headers, payload: {
    ...appearance, colours: { ...appearance.colours, text: appearance.colours.background },
  } })).statusCode, 400);
  assert.equal((await app.inject({ ...save, headers })).statusCode, 200);
  assert.deepEqual(engine.siteAppearance(), appearance);
  assert.equal((await app.inject({ url: origin })).statusCode, 401);
  assert.equal((await app.inject({ url: origin, headers: { authorization: 'Bearer readonly-token' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: origin + '/calendars/check',
    headers: { authorization: 'Bearer readonly-token' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/admin/bookings/some-id/refund/approve',
    headers: { authorization: 'Bearer ops-token' } })).statusCode, 403);
  const page = await app.inject({ url: '/admin' });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
  const checks = await app.inject({ method: 'POST', url: origin + '/calendars/check', headers });
  assert.deepEqual(checks.json().checks.map((check: { writable: boolean }) => check.writable), [true, false]);
  sheets.data = {};
  assert.equal((await app.inject({ method: 'POST', url: origin + '/sheets/refresh', headers })).statusCode, 503);
  const status = (await app.inject({ url: origin, headers })).json();
  assert.equal(status.snapshot.revision, 'mock-v1');
  assert.equal(status.audit[0].actor, 'jane');
  assert.equal(status.audit[0].outcome, 'failed');
  assert.equal((await app.inject({ url: '/ready' })).statusCode, 200);
});
