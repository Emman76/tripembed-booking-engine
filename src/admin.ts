import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BookingError, type SheetsAdapter } from './contracts.ts';
import type { BookingEngine } from './engine.ts';
import { z } from 'zod';
import { contrast, defaultAppearance, siteFonts, siteLanguages } from './appearance.ts';
import { registerAdminOidc } from './admin-oidc-routes.ts';
import type { AdminOidc, AdminRole } from './admin-oidc.ts';
import { invoiceNumber, parseInvoiceNumber, renderInvoice, validateInvoiceLogo, type InvoiceIssuer } from './invoice.ts';
import { invoiceAmounts, invoiceCurrencies, invoiceSections, invoiceSettingsInput, invoiceTemplate,
  maxInvoiceSettingsBody, minorDigits, requiredInvoiceSections, type InvoiceSettings } from './invoice-settings.ts';

import { conciergeInput, googleInput, type IntegrationSettings } from './integration-settings.ts';
import { mailInput, type MailConnection, type MailProtocol } from './mail-connection.ts';
import type { GoogleAccountConnection, GoogleAccountDraft, GoogleAccountLogin, GoogleAccountOAuth } from './google-agency.ts';

export type AdminConfig = {
  integrations?: IntegrationSettings;
  plannerConfigured?: boolean;
  googleAccountOAuth?: Pick<GoogleAccountOAuth, 'callback' | 'begin' | 'finish'>;
  activateGoogleAccount?: (connection: GoogleAccountConnection) => Promise<void>;
  checkGoogle?: Parameters<IntegrationSettings['saveGoogle']>[1];
  checkMail?: (connection: MailConnection) => Promise<void>;
  token?: string;
  actor?: string;
  identities?: AdminIdentity[];
  oidc?: AdminOidc;
  mode: 'mock' | 'google';
  sheets: SheetsAdapter;
  identity: () => Promise<string>;
  calendarAccess: (id: string) => Promise<{ readable: boolean; writable: boolean }>;
};
export type AdminIdentity = { actor: string; token: string; role: AdminRole };

const receiptFields = {
  payment_id: z.string().min(1).max(128),
  amount: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  received_at: z.string(),
};
const receiptInput = z.union([
  z.object({ ...receiptFields, invoice_id: z.number().int().positive() }).strict(),
  z.object({ ...receiptFields, invoice_number: z.string().trim().max(20) }).strict(),
]);

const colour = z.string().regex(/^#[0-9a-f]{6}$/i);
const heading = z.string().trim().max(90);
const locale = z.enum(Object.keys(siteLanguages) as (keyof typeof siteLanguages)[]);
const appearanceInput = z.object({
  defaultLanguage: locale,
  colours: z.object({ background: colour, surface: colour, text: colour, accent: colour }).strict(),
  bodyFont: z.enum(Object.keys(siteFonts) as (keyof typeof siteFonts)[]),
  headingFont: z.enum(Object.keys(siteFonts) as (keyof typeof siteFonts)[]),
  headings: z.partialRecord(locale, heading),
}).strict();

function authorize(request: FastifyRequest, identities: AdminIdentity[]): AdminIdentity {
  const received = Buffer.from(request.headers.authorization ?? '');
  for (const identity of identities) {
    const expected = Buffer.from('Bearer ' + identity.token);
    if (received.length === expected.length && timingSafeEqual(received, expected)) return identity;
  }
  throw new BookingError(401, 'Invalid admin access token');
}

export function registerAdmin(app: FastifyInstance, engine: () => BookingEngine, config: AdminConfig,
  invoiceIssuer: () => InvoiceIssuer | undefined, previousMock: () => BookingEngine | undefined): void {
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/admin') || request.url.startsWith('/api/v1/admin')) {
      reply.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      reply.header('X-Frame-Options', 'DENY');
      reply.header('Referrer-Policy', request.url.startsWith('/admin/callback') ? 'no-referrer' : 'same-origin');
    }
    return payload;
  });
  const identities: AdminIdentity[] = config.identities ?? [];
  const accounts: AdminIdentity[] = config.token
    ? [...identities, { token: config.token, role: 'admin', actor: config.actor ?? 'agency-admin' }] : identities;
  const signedIn = new WeakMap<FastifyRequest, { actor: string; role: AdminRole }>();
  const workspace = config.oidc && registerAdminOidc(app, engine(), config.oidc);
  if (!workspace) app.get('/api/v1/admin/auth', async () => ({ mode: 'token', authenticated: false }));
  function identityFor(request: FastifyRequest) {
    let identity = signedIn.get(request);
    if (!identity) {
      identity = workspace ? workspace.identify(request) : authorize(request, accounts);
      if (!identity) throw new BookingError(401, 'Sign in to the back office');
      signedIn.set(request, identity);
    }
    return identity;
  }
  function principal(request: FastifyRequest, minimum: AdminIdentity['role'] = 'operator') {
    const identity = identityFor(request);
    const roles = { observer: 0, operator: 1, admin: 2 };
    if (roles[identity.role] < roles[minimum]) throw new BookingError(403, 'Insufficient administrative permission');
    return identity.actor;
  }
  async function checkedInvoiceSettings(body: unknown): Promise<InvoiceSettings> {
    const parsed = invoiceSettingsInput.safeParse(body);
    if (!parsed.success) throw new BookingError(400, 'Check the invoice settings, section order and exchange rate');
    const sourceCurrency = engine().invoiceReferenceCurrency();
    if (parsed.data.currency && !sourceCurrency) throw new BookingError(409, 'Load the tour catalogue before setting an invoice currency');
    if (parsed.data.currency && parsed.data.sourceCurrency !== sourceCurrency) {
      throw new BookingError(409, 'The tour currency changed. Reload invoice settings before entering the exchange rate');
    }
    const foreign = parsed.data.currency && parsed.data.currency !== sourceCurrency;
    if (foreign && !parsed.data.exchangeRate) throw new BookingError(400, 'Enter how much one unit of the tour currency buys in the invoice currency');
    await validateInvoiceLogo(parsed.data.logo);
    return { ...parsed.data, sourceCurrency, exchangeRate: foreign ? parsed.data.exchangeRate : null };
  }
  for (const [route, file, type] of [
    ['/admin', 'admin.html', 'text/html'], ['/admin.js', 'admin.js', 'application/javascript'],
    ['/admin.css', 'admin.css', 'text/css'],
  ]) {
    app.get(route, async (_request, reply) => reply.type(type)
      .send(readFileSync(new URL('../public/' + file, import.meta.url))));
  }
  const oauth = config.googleAccountOAuth;
  const activateGoogleAccount = config.activateGoogleAccount;
  const pendingGoogle = new Map<string, { actor: string; draft: GoogleAccountDraft; attempt: GoogleAccountLogin; expires: number }>();
  const ticketName = oauth?.callback.protocol === 'https:' ? '__Secure-travel_google_connect' : 'travel_google_connect';
  const ticketCookie = (ticket: string, seconds: number) => ticketName + '=' + ticket
    + '; Path=/admin/google-connection/callback; HttpOnly; SameSite=Lax; Max-Age=' + seconds
    + (oauth?.callback.protocol === 'https:' ? '; Secure' : '');
  if (oauth && activateGoogleAccount && config.integrations) app.get('/admin/google-connection/callback', async (request, reply) => {
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Set-Cookie', ticketCookie('', 0));
    const ticket = request.headers.cookie?.split(';').map(part => part.trim())
      .find(part => part.startsWith(ticketName + '='))?.slice(ticketName.length + 1);
    const pending = ticket && pendingGoogle.get(ticket);
    const query = z.object({ code: z.string().min(1).max(4096), state: z.string().length(43) }).safeParse(request.query);
    if (!pending || pending.expires < Date.now() || !query.success || pending.attempt.state !== query.data.state) {
      return reply.redirect('/admin?google=failed');
    }
    pendingGoogle.delete(ticket!);
    try {
      const connection = await oauth.finish(query.data.code, pending.attempt, pending.draft);
      await activateGoogleAccount(connection);
      engine().audit(pending.actor, 'Google account connected', 'catalogue active');
      return reply.redirect('/admin?google=connected');
    } catch {
      engine().audit(pending.actor, 'Google account connection failed', 'configuration retained');
      return reply.redirect('/admin?google=failed');
    }
  });
  app.register(async routes => {
    routes.addHook('preHandler', async request => {
      principal(request, request.method === 'GET' ? 'observer' : 'operator');
      if (request.method !== 'GET') workspace?.requireOrigin(request);
    });
    routes.get('/appearance', async request => ({
      canEdit: identityFor(request).role === 'admin',
      appearance: engine().siteAppearance() ?? defaultAppearance,
      fonts: siteFonts,
      languages: siteLanguages,
    }));
    routes.put('/appearance', async request => {
      const actor = principal(request, 'admin');
      const parsed = appearanceInput.safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter valid colours, fonts and headings.');
      const { text, background, surface } = parsed.data.colours;
      if (contrast(text, background) < 4.5 || contrast(text, surface) < 4.5) {
        throw new BookingError(400, 'Text colour must have at least 4.5:1 contrast on both backgrounds.');
      }
      engine().saveSiteAppearance(parsed.data, actor);
      return { appearance: parsed.data };
    });
    routes.get('/invoice-settings', async request => ({
      canEdit: identityFor(request).role === 'admin',
      settings: engine().invoiceConfiguration(), referenceCurrency: engine().invoiceReferenceCurrency(),
      sections: invoiceSections, required: requiredInvoiceSections, currencies: invoiceCurrencies,
    }));
    routes.put('/invoice-settings', { bodyLimit: maxInvoiceSettingsBody }, async request => {
      const actor = principal(request, 'admin');
      const current = engine();
      const settings = await checkedInvoiceSettings(request.body);
      current.saveInvoiceConfiguration(settings, actor);
      return { settings };
    });
    routes.post('/invoice-settings/preview', { bodyLimit: maxInvoiceSettingsBody }, async (request, reply) => {
      principal(request, 'admin');
      const settings = await checkedInvoiceSettings(request.body);
      const source = settings.sourceCurrency ?? 'USD';
      const major = ['IDR', 'VND'].includes(source) ? 2_000_000 : ['JPY', 'KRW', 'INR'].includes(source) ? 30_000 : 900;
      const total = major * 10 ** minorDigits(source);
      const deposit = Math.round(total / 3);
      const date = new Date(Date.now() + 86_400_000).toISOString();
      const amounts = invoiceAmounts(source, total, deposit, [
        { label: 'Private island tour', quantity: 1, amount: total - deposit },
        { label: 'Traveller charges', quantity: 2, amount: deposit },
      ], settings);
      const pdf = await renderInvoice({
        id: 0, booking_id: 'PREVIEW', amount: amounts.deposit, total: amounts.total, currency: amounts.currency,
        departure: date, deadline: date, timezone: 'UTC', tour: 'Private island tour',
        terms: 'Sample terms for this preview.', customer: { name: 'Sample Customer', email: 'guest@example.test' },
        payable: true, invoiceAmounts: amounts, template: invoiceTemplate(settings),
      }, invoiceIssuer() ?? { name: 'Example Travel', billing: '', instructions: 'Sample payment instructions.' });
      return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="invoice-preview.pdf"').send(Buffer.from(pdf));
    });
    routes.get('/integration-settings', async request => {
      if (!config.integrations || identityFor(request).role !== 'admin') return { canEdit: false };
      return { canEdit: true, mailAvailable: Boolean(config.checkMail),
        plannerConfigured: Boolean(config.plannerConfigured),
        googleAccountAvailable: Boolean(oauth && activateGoogleAccount) && !config.integrations.activeGoogle,
        ...config.integrations.summary() };
    });
    const checkingMail = new Set<MailProtocol>();
    routes.put('/integration-settings/mail', async request => {
      const actor = principal(request, 'admin');
      if (!config.integrations || !config.checkMail) throw new BookingError(404, 'Mail settings are unavailable');
      const parsed = mailInput.safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Check the mail server hostname, port, encryption and account details');
      const protocol = parsed.data.enabled ? parsed.data.connection.protocol : parsed.data.protocol;
      const name = protocol.toUpperCase();
      if (checkingMail.has(protocol)) throw new BookingError(409, 'A connection check is already running for ' + name);
      checkingMail.add(protocol);
      try {
        await config.integrations.saveMail(parsed.data, config.checkMail);
        engine().audit(actor, name + ' settings saved', parsed.data.enabled ? 'connection verified' : 'disabled');
        return config.integrations.summary();
      } catch (error) {
        engine().audit(actor, name + ' settings not saved', 'previous settings retained');
        if (error instanceof BookingError) throw error;
        throw new BookingError(503, 'Could not verify the ' + name + ' connection. Check the server details and password.');
      } finally {
        checkingMail.delete(protocol);
      }
    });
    routes.put('/integration-settings/planner', async request => {
      const actor = principal(request, 'admin');
      if (!config.integrations) throw new BookingError(404, 'Integration settings are unavailable');
      const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Choose whether to enable the travel planner');
      if (parsed.data.enabled && !config.plannerConfigured) {
        throw new BookingError(409, 'Configure the DeerFlow gateway before enabling the travel planner');
      }
      config.integrations.setPlannerEnabled(parsed.data.enabled);
      engine().audit(actor, 'Travel planner settings saved', parsed.data.enabled ? 'enabled' : 'disabled');
      return config.integrations.summary();
    });
    routes.put('/integration-settings/concierge', async request => {
      const actor = principal(request, 'admin');
      if (!config.integrations) throw new BookingError(404, 'Integration settings are unavailable');
      const parsed = conciergeInput.safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Check the model ID and OpenRouter budget settings');
      config.integrations.saveConcierge(parsed.data);
      engine().audit(actor, 'Concierge configuration saved', parsed.data.enabled ? 'enabled' : 'disabled');
      return config.integrations.summary();
    });
    routes.post('/integration-settings/google-account', async (request, reply) => {
      const actor = principal(request, 'admin');
      if (!oauth || !activateGoogleAccount || !config.integrations) throw new BookingError(404, 'Google account sign-in is unavailable');
      const parsed = z.object({
        spreadsheetId: z.string().trim().regex(/^[A-Za-z0-9_-]{10,150}$/),
        calendarId: z.string().trim().min(1).max(320).regex(/^\S+$/),
      }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter the booking spreadsheet ID and calendar ID');
      config.integrations.checkAccountDraft(parsed.data);
      for (const [ticket, entry] of pendingGoogle) if (entry.expires <= Date.now()) pendingGoogle.delete(ticket);
      if (pendingGoogle.size >= 50) throw new BookingError(429, 'Too many Google connections are in progress');
      const { url, attempt } = oauth.begin();
      const ticket = randomBytes(32).toString('base64url');
      pendingGoogle.set(ticket, { actor, draft: parsed.data, attempt, expires: Date.now() + 600_000 });
      return reply.header('Set-Cookie', ticketCookie(ticket, 600)).send({ authorizationUrl: url.href });
    });
    let checkingGoogle = false;
    routes.put('/integration-settings/google', { bodyLimit: 24 * 1024 }, async request => {
      const actor = principal(request, 'admin');
      if (!config.integrations || !config.checkGoogle) throw new BookingError(404, 'Integration settings are unavailable');
      if (checkingGoogle) throw new BookingError(409, 'A Google connection check is already running');
      const parsed = googleInput.safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Check the spreadsheet ID, service-account JSON file and scheduling email');
      checkingGoogle = true;
      try {
        await config.integrations.saveGoogle(parsed.data, config.checkGoogle);
        engine().audit(actor, 'Google connection configuration saved', 'restart required');
        return config.integrations.summary();
      } catch (error) {
        engine().audit(actor, 'Google connection check failed', 'configuration retained');
        if (error instanceof BookingError) throw error;
        throw new BookingError(503, 'Google connection could not be verified. Check the service account and API access');
      } finally {
        checkingGoogle = false;
      }
    });
    routes.get('/integrations', async () => {
      const current = engine();
      const { resources, ...snapshot } = current.integrationSnapshot();
      return {
        mode: config.mode, identity: await config.identity().catch(() => null), snapshot,
        calendarInvitationsEnabled: current.calendarInvitationsEnabled,
        resources: resources.map(({ id, role }) => ({ id, role })),
        checks: current.connectionChecks(), audit: current.recentAudit(),
      };
    });
    routes.post('/integrations/sheets/refresh', async request => {
      const actor = principal(request);
      const current = engine();
      try {
        const revision = await current.refresh(config.sheets);
        current.audit(actor, 'Sheets refresh', 'success');
        return { revision };
      } catch {
        current.audit(actor, 'Sheets refresh', 'failed');
        throw new BookingError(503, current.calendarInvitationsEnabled
          ? 'Sheets refresh failed. Check spreadsheet access, unavailable date formats and email addresses for active drivers and guides'
          : 'Sheets refresh failed. Check spreadsheet access, required columns and unavailable date formats');
      }
    });
    routes.post('/integrations/calendars/check', async request => {
      const actor = principal(request);
      const current = engine();
      const calendarAccess = config.calendarAccess;
      const { resources } = current.integrationSnapshot();
      const checks = [];
      for (const { id, role, calendar_id } of resources) {
        const access = await calendarAccess(calendar_id).catch(() => ({ readable: false, writable: false }));
        current.recordCheck('calendar:' + id, access.writable ? 'read and write' : access.readable ? 'read only' : 'access unavailable', access.writable);
        checks.push({ id, role, ...access });
      }
      current.audit(actor, 'Calendar permission check', checks.length && checks.every(check => check.writable) ? 'success' : 'needs attention');
      return { checks };
    });
    routes.post('/integrations/queue/retry', async request => {
      const current = engine();
      const queued = current.retryJobs();
      current.audit(principal(request), 'Retry pending calendar jobs', String(queued));
      return { queued };
    });
    routes.post('/payments/reconcile', async request => {
      const parsed = receiptInput.safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Invalid receipt');
      const invoiceId = 'invoice_number' in parsed.data ? parseInvoiceNumber(parsed.data.invoice_number) : parsed.data.invoice_id;
      if (invoiceId === undefined) throw new BookingError(400, 'Enter the invoice number shown on the PDF, such as DEP-000001');
      const { payment_id, amount, currency, received_at } = parsed.data;
      const receipt = { invoice_id: invoiceId, payment_id: 'bank:' + payment_id, amount, currency, received_at };
      const current = engine();
      const booking = current.recordPayment(receipt);
      current.audit(principal(request), 'Bank deposit reconciled', 'Invoice ' + invoiceNumber(invoiceId) + ' · ' + booking.deposit_status);
      return booking;
    });
    routes.get('/bookings', async request => {
      const includeMobile = identityFor(request).role !== 'observer';
      const bookings = engine().operations(includeMobile);
      const mockBookings = previousMock()?.operations(includeMobile) ?? [];
      return { bookings: [...bookings, ...mockBookings.map(booking => ({ ...booking, archivedMock: true }))] };
    });
    routes.post('/bookings', async request => {
      const parsed = z.object({
        tour_id: z.string().min(1).max(80), departure: z.string(), guest_count: z.number().int().min(1).max(1000),
        guide_language: z.string().min(1).max(80), accepted: z.literal(true),
        customer: z.object({ name: z.string().trim().min(1).max(160), email: z.email(), mobile: z.string().min(1).max(40),
          pickup: z.string().max(300).optional() }).strict(),
      }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter guest details, a departure and explicit acceptance');
      const { tour_id, departure, guest_count, guide_language, customer } = parsed.data;
      const current = engine();
      const quote = await current.createQuote({ tour_id, departure, guest_count, guide_language });
      if (current !== engine()) throw new BookingError(409, 'The catalogue connection changed. Retry the booking');
      const booking = await current.accept(quote.quote_token, customer);
      current.audit(principal(request), 'Manual booking created', booking.id);
      return booking;
    });
    routes.post<{ Params: { id: string } }>('/bookings/:id/cancel', async request => {
      const parsed = z.object({ reason: z.string().trim().min(1).max(500), approve_refund: z.boolean() }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter a cancellation reason and refund decision');
      return engine().cancelBooking(request.params.id, principal(request, parsed.data.approve_refund ? 'admin' : 'operator'),
        parsed.data.reason, parsed.data.approve_refund);
    });
    routes.post<{ Params: { id: string } }>('/bookings/:id/refund', async request => {
      const parsed = z.object({ reference: z.string().trim().min(1).max(128) }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter the verified refund reference');
      return engine().recordRefund(request.params.id, principal(request, 'admin'), parsed.data.reference);
    });
    routes.post<{ Params: { id: string } }>('/bookings/:id/refund/approve', async request =>
      engine().approveRefund(request.params.id, principal(request, 'admin')));
    routes.post<{ Params: { id: string } }>('/bookings/:id/reschedule', async request => {
      const parsed = z.object({ departure: z.string(), reason: z.string().trim().min(1).max(500) }).strict().safeParse(request.body);
      if (!parsed.success) throw new BookingError(400, 'Enter a departure and reason for the schedule change');
      return engine().reschedule(request.params.id, parsed.data.departure, principal(request), parsed.data.reason);
    });
  }, { prefix: '/api/v1/admin' });
}
