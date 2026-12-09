import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { createHash, randomBytes } from 'node:crypto';
import { GoogleCalendar } from './google-calendar.ts';
import { GoogleSheets, type GoogleRequest } from './google-sheets.ts';
import { BookingError, type CalendarAdapter, type CalendarEvent, type Interval } from './contracts.ts';
import { validateCatalogue } from './catalogue.ts';

export type GoogleAccountConnection = { email: string; refreshToken: string; spreadsheetId: string; calendarId: string };
export type GoogleAccountDraft = Pick<GoogleAccountConnection, 'spreadsheetId' | 'calendarId'>;
export type GoogleAccountLogin = { nonce: string; verifier: string; state: string };
const scopes = [
  'openid', 'email', 'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/calendar.events.owned',
];
const callbackPath = '/admin/google-connection/callback';
const randomToken = () => randomBytes(32).toString('base64url');

export class GoogleAccountOAuth {
  readonly callback: URL;
  private readonly clientId: string;
  private readonly secret: string;

  constructor(origin: string, clientId: string, secret: string) {
    const base = new URL(origin);
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) {
      throw new Error('Google connection requires an HTTPS origin or local development URL');
    }
    this.callback = new URL(callbackPath, base);
    this.clientId = clientId;
    this.secret = secret;
  }

  private client() { return new OAuth2Client(this.clientId, this.secret, this.callback.href); }

  begin() {
    const attempt = { state: randomToken(), verifier: randomToken(), nonce: randomToken() };
    const url = new URL(this.client().generateAuthUrl({
      state: attempt.state, code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      code_challenge_method: CodeChallengeMethod.S256, scope: scopes, access_type: 'offline', prompt: 'consent select_account',
    }));
    url.searchParams.set('nonce', attempt.nonce);
    return { url, attempt };
  }

  async finish(code: string, attempt: GoogleAccountLogin, draft: GoogleAccountDraft): Promise<GoogleAccountConnection> {
    const client = this.client();
    const { tokens } = await client.getToken({ code, codeVerifier: attempt.verifier });
    const granted = new Set(tokens.scope?.split(/\s+/));
    if (!tokens.id_token || !tokens.refresh_token || scopes.slice(2).some(scope => !granted.has(scope))) {
      throw new Error('Google did not grant the requested permissions');
    }
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: this.clientId });
    const identity = ticket.getPayload() as (ReturnType<typeof ticket.getPayload> & { nonce?: string });
    if (!identity?.email || !identity.email_verified || identity.nonce !== attempt.nonce) throw new Error('Google account could not be verified');
    const settings = { ...draft, email: identity.email.toLowerCase(), refreshToken: tokens.refresh_token };
    const connection = this.connect(settings);
    const access = await connection.connection();
    if (!access.writable) throw new BookingError(400, 'Choose a booking calendar owned by the connected account');
    const catalogue = validateCatalogue(await connection.loadCatalogue());
    const active = catalogue.resources.filter(resource => resource.active);
    if (!active.some(resource => resource.role === 'driver') || !active.some(resource => resource.role === 'guide')
      || active.some(resource => !resource.email)) throw new BookingError(400, 'Add an email for every active driver and guide in the spreadsheet');
    return settings;
  }

  connect(settings: GoogleAccountConnection) {
    const auth = this.client();
    auth.setCredentials({ refresh_token: settings.refreshToken });
    const request: GoogleRequest = async <T>(url: string, options?: Parameters<GoogleRequest>[1]) =>
      (await auth.request<T>({ url, timeout: 10_000, ...options })).data;
    const sheets = new GoogleSheets(request, settings.spreadsheetId, true);
    const calendar = new AgencyBookingCalendar(new GoogleCalendar(request), settings.calendarId);
    return Object.assign(calendar, {
      loadCatalogue: () => sheets.loadCatalogue(),
      identity: async () => settings.email,
      close: async () => {},
    });
  }
}

function sharedEventId(id: string): string {
  if (!/^[a-f0-9]{32}[de]$/.test(id)) throw new BookingError(409, 'Invalid booking event ID');
  return id.slice(0, -1);
}

function agencyEventDetails(details: NonNullable<CalendarEvent['details']>, provisional = false) {
  const description = details.description.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return {
    summary: provisional ? 'Provisional | ' + details.summary : details.summary,
    description: provisional ? 'Staff invitations follow confirmation.\n\n' + description : description,
  };
}

export class AgencyBookingCalendar implements CalendarAdapter {
  private readonly calendar: GoogleCalendar;
  private readonly calendarId: string;

  constructor(calendar: GoogleCalendar, calendarId: string) {
    this.calendar = calendar;
    this.calendarId = calendarId;
  }

  connection(_resource?: string) { return this.calendar.connection(this.calendarId); }

  async listEngagements(resourceId: string, interval: Interval) {
    const role = resourceId.startsWith('driver:') ? 'driver' : 'guide';
    const events = await this.calendar.listEngagements(this.calendarId, interval, { key: 'assigned_' + role, id: resourceId });
    return events.filter(event => /^[a-f0-9]{32}$/.test(event.id))
      .map(event => ({ ...event, id: event.id + (role === 'driver' ? 'd' : 'e') }));
  }

  async freeBusy(resourceIds: string[], interval: Interval) {
    const results: [string, Interval[] | null][] = [];
    for (let offset = 0; offset < resourceIds.length; offset += 8) {
      const group = resourceIds.slice(offset, offset + 8);
      results.push(...await Promise.all(group.map(async (id): Promise<[string, Interval[] | null]> =>
        [id, await this.listEngagements(id, interval).catch(() => null)])));
    }
    return Object.fromEntries(results);
  }

  createProvisional(_resource: string, event: CalendarEvent) {
    return this.calendar.createProvisional(this.calendarId, { ...event, id: sharedEventId(event.id) },
      event.details && agencyEventDetails(event.details, true));
  }

  async backfillProvisional(_resource: string, event: CalendarEvent) {
    if (event.details) await this.calendar.backfillPrivateProvisional(this.calendarId, { ...event, id: sharedEventId(event.id) },
      agencyEventDetails(event.details, true));
  }

  confirm(_resource: string, id: string, details?: CalendarEvent['details']) {
    return this.calendar.confirm(this.calendarId, sharedEventId(id), details && agencyEventDetails(details), true);
  }

  inviteTogether(id: string, interval: Interval, emails: string[]) {
    return this.calendar.inviteMany(this.calendarId, sharedEventId(id), interval, emails);
  }

  cancel(_resource: string, id: string) {
    return this.calendar.cancel(this.calendarId, sharedEventId(id));
  }
}

