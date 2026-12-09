import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const loginSeconds = 10 * 60;
export const sessionSeconds = 8 * 60 * 60;
const idleMs = 30 * 60_000;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

export type LoginAttempt = { state: string; nonce: string; verifier: string };
export type StaffSubject = { email: string; subject: string };

export class AdminSessionStore {
  #db: DatabaseSync;
  #clock: () => number;

  constructor(db: DatabaseSync, clock: () => number) {
    this.#db = db;
    this.#clock = clock;
  }

  startLogin(attempt: LoginAttempt): string {
    const now = this.#clock();
    const ticket = secret();
    this.#db.prepare('DELETE FROM admin_oidc_logins WHERE expires_at <= ?').run(now);
    this.#db.prepare('INSERT INTO admin_oidc_logins VALUES (?, ?, ?, ?, ?)')
      .run(digest(ticket), attempt.state, attempt.nonce, attempt.verifier, now + loginSeconds * 1000);
    return ticket;
  }

  takeLogin(ticket: string, state: string): LoginAttempt | undefined {
    return this.#db.prepare('DELETE FROM admin_oidc_logins WHERE token_hash = ? AND state = ? AND expires_at > ? RETURNING state, nonce, verifier')
      .get(digest(ticket), state, this.#clock()) as LoginAttempt | undefined;
  }

  startSession(identity: StaffSubject): string | undefined {
    this.#db.prepare('INSERT OR IGNORE INTO admin_oidc_bindings VALUES (?, ?)').run(identity.email, identity.subject);
    const bound = this.#db.prepare('SELECT subject FROM admin_oidc_bindings WHERE email = ?').get(identity.email);
    if (bound?.subject !== identity.subject) return undefined;

    const now = this.#clock();
    const token = secret();
    this.#db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ? OR idle_until <= ?').run(now, now);
    this.#db.prepare('INSERT INTO admin_sessions VALUES (?, ?, ?, ?, ?)')
      .run(digest(token), identity.email, identity.subject, now + sessionSeconds * 1000, now + idleMs);
    return token;
  }

  session(token: string): StaffSubject | undefined {
    const now = this.#clock();
    return this.#db.prepare('UPDATE admin_sessions SET idle_until = ? WHERE token_hash = ? AND expires_at > ? AND idle_until > ? RETURNING email, subject')
      .get(now + idleMs, digest(token), now, now) as StaffSubject | undefined;
  }

  endSession(token: string): void {
    this.#db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(digest(token));
  }
}
