import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BookingEngine } from './engine.ts';
import { BookingError } from './contracts.ts';
import { loginSeconds, sessionSeconds } from './admin-session-store.ts';
import { newLoginAttempt, type AdminOidc } from './admin-oidc.ts';
import { minuteLimiter } from './rate-limit.ts';

function cookie(request: FastifyRequest, name: string): string | undefined {
  const prefix = name + '=';
  const values = (request.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  if (values.length !== 1) return undefined;
  const value = values[0].slice(prefix.length);
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

export function registerAdminOidc(app: FastifyInstance, engine: BookingEngine, config: AdminOidc) {
  const callback = new URL('/admin/callback', config.origin);
  const prefix = config.secure ? '__Host-' : '';
  const loginCookie = prefix + 'travel_admin_login';
  const sessionCookie = prefix + 'travel_admin';
  const rate = minuteLimiter();
  const sessions = engine.adminSessions;
  function makeCookie(name: string, value: string, seconds: number) {
    return name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + seconds + (config.secure ? '; Secure' : '');
  }
  function requireOrigin(request: FastifyRequest) {
    if (request.headers.origin !== config.origin) throw new BookingError(403, 'Invalid request origin');
  }
  function identify(request: FastifyRequest) {
    const token = cookie(request, sessionCookie);
    const identity = token && sessions.session(token);
    const role = identity && config.staff.get(identity.email);
    return identity && role ? { actor: identity.email, role } : undefined;
  }

  app.get('/api/v1/admin/auth', async request => {
    const account = identify(request);
    return { mode: 'google', authenticated: Boolean(account), actor: account?.actor };
  });

  app.get('/admin/login', async (request, reply) => {
    rate('admin-login:' + request.ip, 12);
    const attempt = newLoginAttempt();
    try {
      const destination = await config.provider.authorizationUrl(callback, config.domain, attempt);
      return reply.header('Set-Cookie', makeCookie(loginCookie, sessions.startLogin(attempt), loginSeconds)).redirect(destination.href);
    } catch {
      request.log.warn('Workspace sign-in could not be started');
      return reply.redirect('/admin?signin=unavailable');
    }
  });
  app.get('/admin/callback', async (request, reply) => {
    rate('admin-callback:' + request.ip, 20);
    const clearLogin = makeCookie(loginCookie, '', 0);
    const url = new URL(callback);
    const query = request.url.indexOf('?');
    if (query >= 0) url.search = request.url.slice(query);
    const state = url.searchParams.get('state');
    const ticket = cookie(request, loginCookie);
    try {
      const attempt = ticket && state ? sessions.takeLogin(ticket, state) : undefined;
      if (!attempt) return reply.redirect('/admin?signin=failed');
      const identity = await config.provider.authenticate(url, attempt);
      if (identity.hostedDomain !== config.domain || !config.staff.has(identity.email)) {
        engine.audit('workspace', 'Staff sign-in denied', 'account not permitted');
        return reply.header('Set-Cookie', clearLogin).redirect('/admin?signin=denied');
      }
      const token = sessions.startSession(identity);
      if (!token) {
        engine.audit('workspace', 'Staff sign-in denied', 'account binding mismatch');
        return reply.header('Set-Cookie', clearLogin).redirect('/admin?signin=denied');
      }
      const previous = cookie(request, sessionCookie);
      if (previous) sessions.endSession(previous);
      engine.audit(identity.email, 'Staff signed in', 'success');
      return reply.header('Set-Cookie', [clearLogin, makeCookie(sessionCookie, token, sessionSeconds)]).redirect('/admin');
    } catch {
      request.log.warn('Workspace sign-in could not be completed');
      return reply.header('Set-Cookie', clearLogin).redirect('/admin?signin=failed');
    }
  });
  app.post('/api/v1/admin/logout', async (request, reply) => {
    requireOrigin(request);
    const account = identify(request);
    const token = cookie(request, sessionCookie);
    if (token) sessions.endSession(token);
    if (account) engine.audit(account.actor, 'Staff signed out', 'success');
    return reply.header('Set-Cookie', makeCookie(sessionCookie, '', 0)).code(204).send();
  });
  return { identify, requireOrigin };
}
