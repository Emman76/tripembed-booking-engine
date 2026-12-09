import * as oidc from 'openid-client';
import { z } from 'zod';
import type { LoginAttempt, StaffSubject } from './admin-session-store.ts';

export type AdminRole = 'admin' | 'operator' | 'observer';

export interface StaffIdentityProvider {
  authorizationUrl(callback: URL, domain: string, attempt: LoginAttempt): Promise<URL>;
  authenticate(callback: URL, attempt: LoginAttempt): Promise<StaffSubject & { hostedDomain: string }>;
}

export type AdminOidc = {
  origin: string;
  secure: boolean;
  domain: string;
  staff: ReadonlyMap<string, AdminRole>;
  provider: StaffIdentityProvider;
};

export function newLoginAttempt(): LoginAttempt {
  return { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier() };
}

export function googleStaffProvider(clientId: string, secret: string, fetcher?: oidc.CustomFetch): StaffIdentityProvider {
  let configuration: Promise<oidc.Configuration> | undefined;
  function connect() {
    configuration ??= oidc.discovery(new URL('https://accounts.google.com'), clientId, secret, undefined, {
      timeout: 10,
      ...(fetcher && { [oidc.customFetch]: fetcher }),
    }).then(config => {
      oidc.enableNonRepudiationChecks(config);
      return config;
    }).catch(error => {
      configuration = undefined;
      throw error;
    });
    return configuration;
  }
  return {
    async authorizationUrl(callback, domain, attempt) {
      return oidc.buildAuthorizationUrl(await connect(), {
        redirect_uri: callback.href, scope: 'openid email', prompt: 'select_account', hd: domain,
        state: attempt.state, nonce: attempt.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier), code_challenge_method: 'S256',
      });
    },
    async authenticate(callback, attempt) {
      const tokens = await oidc.authorizationCodeGrant(await connect(), callback, {
        expectedState: attempt.state, expectedNonce: attempt.nonce, pkceCodeVerifier: attempt.verifier,
      });
      const claims = tokens.claims();
      if (claims?.email_verified !== true || typeof claims.email !== 'string' || typeof claims.hd !== 'string'
        || typeof claims.sub !== 'string' || !claims.sub) {
        throw new Error('Verified Workspace identity required');
      }
      return { subject: claims.sub, email: claims.email.toLowerCase(), hostedDomain: claims.hd.toLowerCase() };
    },
  };
}

const staffInput = z.array(z.object({
  email: z.email().transform(value => value.toLowerCase()),
  role: z.enum(['admin', 'operator', 'observer']),
}).strict()).min(1).max(100);

export function configuredAdminOidc(env: NodeJS.ProcessEnv, appBase?: string): AdminOidc | undefined {
  const mode = env.ADMIN_AUTH_MODE || undefined;
  if (mode && mode !== 'google' && mode !== 'token') throw new Error('ADMIN_AUTH_MODE must be google or token');
  const { ADMIN_GOOGLE_CLIENT_ID: clientId, ADMIN_GOOGLE_CLIENT_SECRET: secret,
    ADMIN_GOOGLE_DOMAIN: workspaceDomain, ADMIN_GOOGLE_STAFF_JSON: staffJson } = env;
  if (!mode && !clientId && !secret && !workspaceDomain && !staffJson) return undefined;
  if (mode === 'token') {
    if (clientId || secret || workspaceDomain || staffJson) throw new Error('Remove Google sign-in settings before enabling token mode');
    return undefined;
  }
  if (!clientId || !secret || !workspaceDomain || !staffJson || !appBase) {
    throw new Error('Workspace sign-in requires client ID, secret, domain, staff allowlist and APP_BASE_URL');
  }
  const base = new URL(appBase);
  const secure = base.protocol === 'https:';
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.username || base.password || base.pathname !== '/' || base.search || base.hash
    || (!secure && !(base.protocol === 'http:' && loopback))) {
    throw new Error('Workspace sign-in requires an HTTPS APP_BASE_URL origin, or HTTP on loopback for local development');
  }
  const domain = workspaceDomain.trim().toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new Error('Invalid Workspace domain');
  let data: unknown;
  try { data = JSON.parse(staffJson); } catch { throw new Error('ADMIN_GOOGLE_STAFF_JSON must be valid JSON'); }
  const staff = staffInput.safeParse(data);
  if (!staff.success || !staff.data.some(identity => identity.role === 'admin')
    || new Set(staff.data.map(identity => identity.email)).size !== staff.data.length
    || staff.data.some(identity => !identity.email.endsWith('@' + domain))) {
    throw new Error('List unique Workspace staff emails for the configured domain and include at least one admin');
  }
  return { origin: base.origin, secure, domain, staff: new Map(staff.data.map(({ email, role }) => [email, role])),
    provider: googleStaffProvider(clientId, secret) };
}
