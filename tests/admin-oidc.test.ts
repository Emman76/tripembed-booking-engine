import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import type { CustomFetch } from 'openid-client';
import { configuredAdminOidc, googleStaffProvider, newLoginAttempt, type AdminRole, type StaffIdentityProvider } from '../src/admin-oidc.ts';
import { defaultAppearance } from '../src/appearance.ts';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

const origin = 'https://booking.example.test';
const domain = 'example.test';
const callback = new URL('/admin/callback', origin);
const now = Date.parse('2030-01-30T00:00:00Z');

test('Google adapter sends state, nonce and PKCE, and verifies the identity token signature', async () => {
  const issuer = 'https://accounts.google.com';
  const clientId = 'test-client';
  const clientSecret = 'fixture-secret';
  const now = Math.floor(Date.now() / 1000);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const attempt = newLoginAttempt();
  let verifiedEmail = true;
  let tamper = false;
  const fetcher: CustomFetch = async (input, options) => {
    const address = new URL(input.toString());
    if (address.pathname === '/.well-known/openid-configuration') return Response.json({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks', response_types_supported: ['code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
      code_challenge_methods_supported: ['S256'],
    });
    if (address.pathname === '/jwks') return Response.json({ keys: [
      { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' },
    ] });
    assert.equal(address.pathname, '/token');
    const form = new URLSearchParams(String(options?.body));
    assert.equal(form.get('code_verifier'), attempt.verifier);
    assert.equal(form.get('redirect_uri'), callback.href);
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
    const header = encode({ alg: 'RS256', kid: 'fixture' });
    const body = encode({ iss: issuer, aud: clientId, sub: 'fixture-subject', nonce: attempt.nonce,
      email: 'Owner@Example.test', email_verified: verifiedEmail, hd: domain, iat: now, exp: now + 300 });
    const signature = sign('sha256', Buffer.from(header + '.' + body), privateKey).toString('base64url');
    return Response.json({ token_type: 'Bearer', access_token: 'fixture-access',
      id_token: [header, body, tamper ? Buffer.from('bad signature').toString('base64url') : signature].join('.') });
  };
  const provider = googleStaffProvider(clientId, clientSecret, fetcher);
  const url = await provider.authorizationUrl(callback, domain, attempt);
  assert.equal(url.searchParams.get('hd'), domain);
  assert.equal(url.searchParams.get('scope'), 'openid email');
  assert.equal(url.searchParams.get('state'), attempt.state);
  assert.equal(url.searchParams.get('nonce'), attempt.nonce);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const returned = new URL(callback);
  returned.search = new URLSearchParams({ state: attempt.state, code: 'fixture-code' }).toString();
  assert.deepEqual(await provider.authenticate(returned, attempt), {
    email: 'owner@example.test', hostedDomain: domain, subject: 'fixture-subject',
  });
  verifiedEmail = false;
  await assert.rejects(provider.authenticate(returned, attempt), /Verified Workspace identity required/);
  verifiedEmail = true;
  tamper = true;
  await assert.rejects(provider.authenticate(returned, attempt));
});

test('Workspace sign-in is single-use, bound to the browser, and replaces token authorization', async t => {
  let clock = now;
  const calendar = new MockCalendar();
  const sheets = new MockSheets();
  const engine = new BookingEngine(calendar, { clock: () => clock });
  await engine.refresh(sheets);
  let email = 'owner@example.test';
  let hostedDomain = domain;
  let subject = 'first-subject';
  let exchanged = 0;
  const provider: StaffIdentityProvider = {
    async authorizationUrl(callback, _domain, attempt) {
      assert.equal(callback.href, origin + '/admin/callback');
      const url = new URL('https://accounts.google.com/authorize');
      url.searchParams.set('state', attempt.state);
      return url;
    },
    async authenticate(url, attempt) {
      assert.equal(url.searchParams.get('state'), attempt.state);
      assert.equal(url.searchParams.get('code'), 'fixture');
      exchanged++;
      return { email, hostedDomain, subject };
    },
  };
  const staff = new Map<string, AdminRole>([[email, 'admin'], ['viewer@example.test', 'observer']]);
  const app = createApp(engine, undefined, false, {
    token: 'former-token', sheets, mode: 'mock', identity: async () => 'mock',
    calendarAccess: async () => ({ readable: true, writable: true }),
    oidc: { provider, origin, domain, staff, secure: true },
  });
  t.after(async () => { await app.close(); engine.close(); calendar.close(); });
  const protectedUrl = '/api/v1/admin/appearance';
  assert.equal((await app.inject({ url: protectedUrl, headers: { authorization: 'Bearer former-token' } })).statusCode, 401);
  async function start() {
    const response = await app.inject('/admin/login');
    assert.equal(response.statusCode, 302);
    const setCookie = String(response.headers['set-cookie']);
    assert.match(setCookie, /^__Host-travel_admin_login=.*HttpOnly.*SameSite=Lax.*Secure/);
    const state = new URL(response.headers.location!).searchParams.get('state')!;
    return { cookie: setCookie.split(';')[0], path: '/admin/callback?' + new URLSearchParams({ code: 'fixture', state }) };
  }
  async function complete(attempt: Awaited<ReturnType<typeof start>>) {
    return app.inject({ url: attempt.path, headers: { cookie: attempt.cookie } });
  }
  function sessionHeader(response: Awaited<ReturnType<typeof complete>>): string {
    const cookies = response.headers['set-cookie'] as string[];
    const value = cookies.find(item => item.startsWith('__Host-travel_admin='));
    assert.ok(value);
    assert.match(value, /HttpOnly.*SameSite=Lax.*Secure/);
    return value.split(';')[0];
  }

  const expired = await start();
  clock += 11 * 60_000;
  assert.equal((await complete(expired)).headers.location, '/admin?signin=failed');
  const pending = await start();
  assert.equal((await app.inject(pending.path)).headers.location, '/admin?signin=failed');
  assert.equal((await app.inject({ url: pending.path.replace(/state=[^&]+/, 'state=incorrect'), headers: { cookie: pending.cookie } }))
    .headers.location, '/admin?signin=failed');
  assert.equal(exchanged, 0);
  const signedIn = await complete(pending);
  assert.equal(signedIn.headers.location, '/admin');
  const cookie = sessionHeader(signedIn);
  assert.equal((await complete(pending)).headers.location, '/admin?signin=failed');
  assert.equal(exchanged, 1);
  assert.equal((await app.inject({ url: protectedUrl, headers: { cookie } })).json().canEdit, true);
  assert.equal((await app.inject({ url: '/api/v1/admin/auth', headers: { cookie } })).json().actor, email);
  const update = { method: 'PUT' as const, url: protectedUrl, payload: defaultAppearance };
  assert.equal((await app.inject({ ...update, headers: { cookie } })).statusCode, 403);
  assert.equal((await app.inject({ ...update, headers: { cookie, origin: 'https://untrusted.example.test' } })).statusCode, 403);
  assert.equal((await app.inject({ ...update, headers: { cookie, origin } })).statusCode, 200);
  assert.ok(engine.recentAudit().some(row => row.actor === email && row.action === 'Booking site appearance saved'));

  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/admin/logout', headers: { cookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/admin/logout', headers: { cookie, origin } })).statusCode, 204);
  assert.equal((await app.inject({ url: protectedUrl, headers: { cookie } })).statusCode, 401);
  hostedDomain = 'elsewhere.test';
  assert.equal((await complete(await start())).headers.location, '/admin?signin=denied');
  hostedDomain = domain;
  subject = 'reassigned-account';
  assert.equal((await complete(await start())).headers.location, '/admin?signin=denied');
  email = 'viewer@example.test';
  const viewer = sessionHeader(await complete(await start()));
  assert.equal((await app.inject({ url: protectedUrl, headers: { cookie: viewer } })).json().canEdit, false);
  assert.equal((await app.inject({ ...update, headers: { cookie: viewer, origin } })).statusCode, 403);
  clock += 31 * 60_000;
  assert.equal((await app.inject({ url: protectedUrl, headers: { cookie: viewer } })).statusCode, 401);
});

test('Workspace configuration rejects missing settings and non-loopback HTTP', () => {
  assert.throws(() => configuredAdminOidc({ ADMIN_AUTH_MODE: 'google' }, origin), /requires client ID/);
  const env = { ADMIN_AUTH_MODE: 'google', ADMIN_GOOGLE_CLIENT_ID: 'fixture', ADMIN_GOOGLE_CLIENT_SECRET: 'fixture',
    ADMIN_GOOGLE_DOMAIN: domain, ADMIN_GOOGLE_STAFF_JSON: JSON.stringify([{ email: 'owner@example.test', role: 'admin' }]) };
  assert.throws(() => configuredAdminOidc(env, 'http://booking.example.test'), /requires an HTTPS/);
  assert.equal(configuredAdminOidc(env, 'http://localhost:3000')?.secure, false);
  assert.equal(configuredAdminOidc(env, origin)?.secure, true);
});
