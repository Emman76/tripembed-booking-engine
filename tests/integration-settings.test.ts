import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BookingError } from '../src/contracts.ts';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

test('agency admins can manage private connections and disable every public concierge entry point', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'booking-connections-test-'));
  const otherDirectory = join(directory, 'agency-two');
  const integrations = new IntegrationSettings(directory);
  const other = new IntegrationSettings(otherDirectory);
  const calendar = new MockCalendar();
  const sheets = new MockSheets();
  const engine = new BookingEngine(calendar);
  await engine.refresh(sheets);
  const app = createApp(engine, undefined, false, {
    token: 'agency-admin', identities: [{ token: 'agency-operator', role: 'operator', actor: 'operator' }],
    integrations, mode: 'mock', sheets, identity: async () => 'test',
    calendarAccess: async () => ({ readable: true, writable: true }),
    checkGoogle: async settings => {
      if (settings.spreadsheetId === 'cannot-read-sheet') throw new BookingError(400, 'Spreadsheet cannot be read');
    },
  }, undefined, undefined, {
    conciergeSettings: () => ({ enabled: integrations.conciergeEnabled(), connection: integrations.concierge() }),
  });
  t.after(async () => {
    await app.close();
    engine.close();
    calendar.close();
    for (const name of ['integration-settings.enc', 'integration-settings.key', 'integration-settings.enc.tmp']) {
      rmSync(join(directory, name), { force: true });
    }
    rmdirSync(otherDirectory);
    rmdirSync(directory);
  });
  const url = '/api/v1/admin/integration-settings';
  const headers = { authorization: 'Bearer agency-admin' };
  const put = (path: string, payload: object) => app.inject({ method: 'PUT', url: url + path, headers, payload });
  const chat = () => app.inject({ method: 'POST', url: '/api/v1/session/chat', payload: { message: 'Find a tour' } });
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.deepEqual((await app.inject({ url, headers: { authorization: 'Bearer agency-operator' } })).json(), { canEdit: false });
  const openRouterKey = 'test-openrouter-key-for-agency';
  const draft = { enabled: true, apiKey: openRouterKey, model: 'example/model', monthlyBudget: 2, maxRequestCost: 0.01 };
  assert.equal((await app.inject({ method: 'PUT', url: url + '/concierge',
    headers: { authorization: 'Bearer agency-operator' }, payload: draft })).statusCode, 403);
  assert.equal((await chat()).statusCode, 404);
  assert.equal((await app.inject({ url: '/concierge.js' })).body, '');
  assert.equal((await put('/concierge', { ...draft, apiKey: '' })).statusCode, 400);

  const enabled = await put('/concierge', draft);
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal(enabled.json().concierge.enabled, true);
  assert.ok(!(await app.inject({ url: '/concierge.js' })).body.includes(openRouterKey));
  assert.ok((await app.inject({ url: '/concierge.js' })).body.includes('Travel concierge'));
  assert.equal((await chat()).statusCode, 401);
  assert.equal(other.conciergeEnabled(), false);
  assert.equal(other.concierge(), undefined);
  assert.equal((await put('/concierge', { ...draft, apiKey: '', enabled: false })).statusCode, 200);
  assert.equal((await app.inject({ url: '/embed/concierge' })).headers.location, '/embed/booking');
  assert.equal((await chat()).statusCode, 404);
  assert.equal(integrations.concierge()?.apiKey, openRouterKey);

  const privateKey = '-----BEGIN PRIVATE KEY-----\nMock-private-test-value\n-----END PRIVATE KEY-----\n';
  const credentials = { type: 'service_account', client_email: 'service@example.test', private_key: privateKey };
  assert.equal((await put('/google', { spreadsheetId: 'cannot-read-sheet', credentials })).statusCode, 400);
  assert.equal(integrations.summary().google.hasCredentials, false);
  const spreadsheetId = 'agency-one-test-sheet';
  const staged = await put('/google', { spreadsheetId, credentials });
  assert.equal(staged.statusCode, 200, staged.body);
  assert.equal(staged.json().google.pendingRestart, true);
  assert.equal(integrations.activeGoogle, undefined);
  assert.equal(other.activeGoogle, undefined);
  const encrypted = readFileSync(join(directory, 'integration-settings.enc'), 'utf8');
  const privateValues = /test-openrouter-key-for-agency|Mock-private-test-value/;
  assert.doesNotMatch(encrypted, privateValues);
  assert.doesNotMatch((await app.inject({ url, headers })).body, privateValues);
  assert.doesNotMatch((await app.inject({ url: '/api/v1/widget-config' })).body, privateValues);
  const reopened = new IntegrationSettings(directory);
  assert.equal(reopened.summary().google.pendingRestart, false);
  assert.equal(reopened.activeGoogle?.spreadsheetId, spreadsheetId);
  assert.equal(reopened.conciergeEnabled(), false);
  assert.equal(reopened.concierge()?.apiKey, openRouterKey);
  await assert.rejects(reopened.saveGoogle({ spreadsheetId: 'different-agency-sheet' }, async () => {}),
    { status: 409 });
});

