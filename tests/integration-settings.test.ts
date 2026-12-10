import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BookingError } from '../src/contracts.ts';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { verifyMailConnection, type MailConnection } from '../src/mail-connection.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

test('agency admins can manage private connections and disable every public concierge entry point', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'booking-connections-test-'));
  const otherDirectory = join(directory, 'agency-two');
  const integrations = new IntegrationSettings(directory, undefined, undefined, {
    protocol: 'smtp', host: 'legacy.example.test', port: 587, security: 'starttls', username: '', from: 'bookings@example.test',
  });
  const checkedMail: MailConnection[] = [];
  const other = new IntegrationSettings(otherDirectory);
  const calendar = new MockCalendar();
  const sheets = new MockSheets();
  const engine = new BookingEngine(calendar);
  await engine.refresh(sheets);
  const app = createApp(engine, undefined, false, {
    token: 'agency-admin', identities: [{ token: 'agency-operator', role: 'operator', actor: 'operator' }],
    integrations, mode: 'mock', sheets, identity: async () => 'test',
    calendarAccess: async () => ({ readable: true, writable: true }),
    checkMail: async connection => {
      checkedMail.push(connection);
      if (connection.password === 'denied') throw new Error('Provider response containing sensitive data');
    },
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
  assert.equal(integrations.smtp()?.connection.host, 'legacy.example.test');
  const smtp = { protocol: 'smtp', host: 'smtp.example.test', port: 465, security: 'tls',
    username: 'mailbox@example.test', password: 'smtp-fixture-mail-password', from: 'bookings@example.test' };
  const imap = { protocol: 'imap', host: 'imap.example.test', port: 993, security: 'tls',
    username: 'mailbox@example.test', password: 'imap-fixture-mail-password' };
  const saveMail = (connection: object) => put('/mail', { enabled: true, connection });
  assert.equal((await app.inject({ method: 'PUT', url: url + '/mail',
    headers: { authorization: 'Bearer agency-operator' }, payload: { enabled: true, connection: smtp } })).statusCode, 403);
  assert.equal(checkedMail.length, 0);
  const savedSmtp = await saveMail(smtp);
  assert.equal(savedSmtp.statusCode, 200, savedSmtp.body);
  assert.equal(savedSmtp.json().mail.smtp.hasPassword, true);
  assert.doesNotMatch(savedSmtp.body, /smtp-fixture-mail-password/);
  assert.equal(integrations.smtp()?.connection.host, smtp.host);
  assert.equal(integrations.smtp()?.managed, true);
  assert.equal(other.smtp(), undefined);
  assert.equal((await saveMail(imap)).statusCode, 200);
  assert.equal((await saveMail({ ...smtp, host: 'other.example.test', password: '' })).statusCode, 400);
  assert.equal((await saveMail({ ...smtp, password: '' })).statusCode, 200);
  assert.equal(checkedMail.at(-1)?.password, smtp.password);
  const rejectedMail = await saveMail({ ...smtp, password: 'denied' });
  assert.equal(rejectedMail.statusCode, 503);
  assert.doesNotMatch(rejectedMail.body, /sensitive data/);
  assert.equal(integrations.smtp()?.connection.password, smtp.password);
  assert.equal((await put('/mail', { enabled: false, protocol: 'smtp' })).statusCode, 200);
  assert.equal(integrations.smtp(), undefined);
  assert.equal(integrations.summary().mail.imap.enabled, true);
  // Both protocols must reject a private destination before opening a socket.
  for (const connection of [
    { ...smtp, protocol: 'smtp', security: 'tls' }, { ...imap, protocol: 'imap', security: 'tls' },
  ] as const) {
    await assert.rejects(verifyMailConnection({ ...connection, host: '127.0.0.1' }), { status: 400 });
  }

  const encrypted = readFileSync(join(directory, 'integration-settings.enc'), 'utf8');
  const privateValues = /test-openrouter-key-for-agency|Mock-private-test-value|(?:smtp|imap)-fixture-mail-password/;
  assert.doesNotMatch(encrypted, privateValues);
  assert.doesNotMatch((await app.inject({ url, headers })).body, privateValues);
  assert.doesNotMatch((await app.inject({ url: '/api/v1/widget-config' })).body, privateValues);
  const reopened = new IntegrationSettings(directory);
  assert.equal(reopened.summary().google.pendingRestart, false);
  assert.equal(reopened.activeGoogle?.spreadsheetId, spreadsheetId);
  assert.equal(reopened.conciergeEnabled(), false);
  assert.equal(reopened.concierge()?.apiKey, openRouterKey);
  assert.equal(reopened.smtp(), undefined);
  assert.equal(reopened.summary().mail.imap.hasPassword, true);
  await assert.rejects(reopened.saveGoogle({ spreadsheetId: 'different-agency-sheet' }, async () => {}),
    { status: 409 });
});

