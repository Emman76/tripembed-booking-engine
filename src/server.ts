import { createApp } from './http.ts';
import { BookingRuntime } from './booking-runtime.ts';
import { GoogleMcp } from './google-mcp.ts';
import { bookingEmail } from './mail.ts';
import { smtpTransport, verifyMailConnection, type SmtpConnection } from './mail-connection.ts';
import { z } from 'zod';
import { configuredAdminOidc } from './admin-oidc.ts';
import { IntegrationSettings } from './integration-settings.ts';
import { validateCatalogue } from './catalogue.ts';
import { BookingError } from './contracts.ts';
import { GoogleAccountOAuth } from './google-agency.ts';
import { deerFlowPlanner } from './travel-planner.ts';

const dataRoot = process.env.BOOKING_DATA_DIR ?? 'data';
const credentialPath = process.env.GOOGLE_CREDENTIALS_PATH;
const spreadsheetId = process.env.GOOGLE_MASTER_SPREADSHEET_ID;
const calendarDelegate = process.env.GOOGLE_CALENDAR_DELEGATE_EMAIL?.trim();
if (Boolean(credentialPath) !== Boolean(spreadsheetId)) throw new Error('Set both Google integration variables');
if (calendarDelegate && (!z.email().safeParse(calendarDelegate).success || !credentialPath)) {
  throw new Error('Set a valid Calendar delegate email and Google integration credentials');
}
const openRouterKey = process.env.OPENROUTER_API_KEY;
const models = [...new Set([process.env.LLM_CONCIERGE_MODEL, process.env.LLM_FALLBACK_MODEL].filter((model): model is string => Boolean(model)))];
const monthlyBudget = Number(process.env.LLM_MONTHLY_BUDGET_USD ?? 10);
const maxRequestCost = Number(process.env.LLM_MAX_REQUEST_COST_USD);
const legacyConcierge = openRouterKey && models.length && Number.isFinite(monthlyBudget) && monthlyBudget > 0
  && Number.isFinite(maxRequestCost) && maxRequestCost > 0
  ? { apiKey: openRouterKey, models, monthlyBudget, maxRequestCost } : undefined;
const appBase = process.env.APP_BASE_URL;
const deerFlowUrl = process.env.DEERFLOW_BASE_URL?.trim();
const deerFlowToken = process.env.DEERFLOW_API_TOKEN?.trim();
const deerFlowUser = process.env.DEERFLOW_USERNAME?.trim();
const deerFlowPassword = process.env.DEERFLOW_PASSWORD;
if (deerFlowUrl && (Boolean(deerFlowUser) !== Boolean(deerFlowPassword) || (deerFlowToken && deerFlowUser))) {
  throw new Error('Configure DeerFlow with a username and password or an API token');
}
const deerFlowAuth = deerFlowUser && deerFlowPassword ? { username: deerFlowUser, password: deerFlowPassword } : deerFlowToken;
const planner = deerFlowUrl ? deerFlowPlanner(deerFlowUrl, deerFlowAuth) : undefined;
const smtpHost = process.env.SMTP_HOST;
const smtpFrom = process.env.SMTP_FROM;
const smtpPort = Number(process.env.SMTP_PORT ?? 587);
const legacySmtp: SmtpConnection | undefined = smtpHost && smtpFrom && appBase ? {
  protocol: 'smtp', host: smtpHost, port: smtpPort, from: smtpFrom, security: smtpPort === 465 ? 'tls' : 'starttls',
  username: process.env.SMTP_USER ?? '', password: process.env.SMTP_PASSWORD,
} : undefined;
const integrations = new IntegrationSettings(dataRoot, legacyConcierge,
  credentialPath && spreadsheetId ? { credentialPath, spreadsheetId, delegateEmail: calendarDelegate } : undefined, legacySmtp);
const oauthId = process.env.GOOGLE_BOOKING_CLIENT_ID;
const oauthSecret = process.env.GOOGLE_BOOKING_CLIENT_SECRET;
const googleAccountOAuth = oauthId && oauthSecret && appBase ? new GoogleAccountOAuth(appBase, oauthId, oauthSecret) : undefined;
const googleAccount = integrations.activeGoogleAccount;
if (googleAccount && !googleAccountOAuth) throw new Error('Configure the Google booking OAuth client to use the saved Google account');
const settings = integrations.activeGoogle;
const google = googleAccount ? googleAccountOAuth!.connect(googleAccount)
  : settings ? await GoogleMcp.connect('credentials' in settings ? settings.credentials : settings.credentialPath,
    settings.spreadsheetId, settings.delegateEmail) : undefined;
const booking = new BookingRuntime(dataRoot, integrations, google,
  googleAccountOAuth && (connection => googleAccountOAuth.connect(connection)));

const token = google ? undefined : process.env.MOCK_OPERATOR_TOKEN;
if (token && !/^[A-Za-z0-9_.-]{24,}$/.test(token)) throw new Error('MOCK_OPERATOR_TOKEN must be at least 24 bearer-safe characters');
const adminOidc = configuredAdminOidc(process.env, appBase);
const adminToken = adminOidc ? undefined : process.env.ADMIN_ACCESS_TOKEN;
if (adminToken && !/^[A-Za-z0-9_.-]{32,}$/.test(adminToken)) throw new Error('ADMIN_ACCESS_TOKEN must be at least 32 bearer-safe characters');
let staffConfig: unknown;
try {
  staffConfig = JSON.parse((adminOidc ? undefined : process.env.ADMIN_IDENTITIES_JSON) || '[]');
} catch {
  throw new Error('ADMIN_IDENTITIES_JSON must be valid JSON');
}
const staff = z.array(z.object({ actor: z.string().trim().min(1).max(100), token: z.string().regex(/^[A-Za-z0-9_.-]{32,}$/),
  role: z.enum(['admin', 'operator', 'observer']) })).max(30)
  .safeParse(staffConfig);
if (!staff.success || new Set(staff.data.map(identity => identity.token)).size !== staff.data.length
  || staff.data.some(identity => identity.token === adminToken)) throw new Error('Invalid or duplicate admin identity configuration');
const stripeEnabled = process.env.PAYMENT_PROVIDER === 'stripe';
const stripeApiKey = process.env.PAYMENT_API_KEY;
const stripeSecret = process.env.PAYMENT_WEBHOOK_SECRET;
if (stripeEnabled && (!stripeApiKey || !stripeSecret || !appBase || new URL(appBase).protocol !== 'https:')) {
  throw new Error('Stripe requires PAYMENT_API_KEY, PAYMENT_WEBHOOK_SECRET and an HTTPS APP_BASE_URL');
}
const googleInvoiceIssuer = {
  name: process.env.AGENCY_LEGAL_NAME ?? 'Travel Agency',
  billing: process.env.AGENCY_BILLING_DETAILS ?? '',
  instructions: process.env.BANK_TRANSFER_INSTRUCTIONS ?? (stripeEnabled ? 'Open the booking page to pay securely online.'
    : 'Contact the agency for payment instructions.'),
};
const mockInvoiceIssuer = { ...googleInvoiceIssuer, name: process.env.AGENCY_LEGAL_NAME ?? 'Sample Travel Agency',
  instructions: process.env.BANK_TRANSFER_INSTRUCTIONS ?? (stripeEnabled ? googleInvoiceIssuer.instructions : 'Mock deposit only.') };
const invoiceIssuer = () => booking.currentBooking.google ? googleInvoiceIssuer : mockInvoiceIssuer;
const app = createApp(booking, token, true, adminOidc || adminToken || staff.data.length ? {
  oidc: adminOidc, token: adminToken, actor: process.env.ADMIN_ACTOR ?? 'agency-admin', identities: staff.data,
  plannerConfigured: Boolean(planner),
  get mode() { return booking.currentBooking.google ? 'google' : 'mock'; },
  get sheets() { return booking.currentBooking.sheets; },
  identity: () => booking.currentBooking.google?.identity() ?? Promise.resolve('Local mock'), integrations, googleAccountOAuth,
  activateGoogleAccount: connection => booking.activateGoogleAccount(connection),
  checkMail: connection => {
    if (connection.protocol === 'smtp' && !appBase) throw new BookingError(409, 'Set APP_BASE_URL before enabling invoice email');
    return verifyMailConnection(connection);
  },
  checkGoogle: async candidate => {
    const client = await GoogleMcp.connect(candidate.credentials, candidate.spreadsheetId, candidate.delegateEmail);
    try {
      let catalogue;
      try { catalogue = validateCatalogue(await client.loadCatalogue()); }
      catch { throw new BookingError(400, 'Could not load a valid catalogue. Check the spreadsheet ID, sharing and required tabs'); }
      const resources = catalogue.resources.filter(resource => resource.active);
      if (!resources.length) throw new BookingError(400, 'The catalogue has no active drivers or guides');
      if (candidate.delegateEmail && resources.some(resource => !resource.email)) {
        throw new BookingError(400, 'Active drivers and guides need email addresses for invitations');
      }
      for (let offset = 0; offset < resources.length; offset += 8) {
        const group = resources.slice(offset, offset + 8);
        const access = await Promise.all(group.map(resource => client.connection(resource.calendar_id).catch(() => null)));
        const denied = group.find((_, index) => !access[index]?.writable);
        if (denied) throw new BookingError(400, 'Calendar write access is missing for ' + denied.id);
      }
    } finally {
      await client.close();
    }
  },
  get calendarAccess() {
    const current = booking.currentBooking.google;
    return (id: string) => current?.connection(id) ?? Promise.resolve({ readable: true, writable: true });
  },
} : undefined, invoiceIssuer, stripeEnabled ? { apiKey: stripeApiKey!, webhookSecret: stripeSecret!, appBase: appBase! } : undefined, {
  allowedOrigins: process.env.ALLOWED_EMBED_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean),
  brand: process.env.AGENCY_BRAND_NAME ?? process.env.AGENCY_LEGAL_NAME,
  stripe: stripeEnabled,
  conciergeSettings: () => ({ enabled: integrations.conciergeEnabled(), connection: integrations.concierge() }),
  planner,
  plannerEnabled: () => integrations.plannerEnabled(),
}, mockInvoiceIssuer);
let refresh: Promise<string | void> | undefined;
function refreshCatalogue(): Promise<string | void> {
  const { engine, sheets } = booking.currentBooking;
  refresh ??= engine.refresh(sheets).catch(() => {
    app.log.error('Catalogue refresh failed; keeping last validated snapshot');
  }).finally(() => { refresh = undefined; });
  return refresh;
}
if (!google) await refreshCatalogue();
else void refreshCatalogue();
const port = Number(process.env.APP_PORT ?? 3050);
await app.listen({ port, host: process.env.APP_HOST ?? '127.0.0.1' });

const refreshTimer = setInterval(() => { void refreshCatalogue(); }, 300_000);
let currentWork: Promise<void> | undefined;
const workTimer = setInterval(() => {
  if (!currentWork) {
    const fail = (error: unknown) => app.log.error(error, 'Job loop failed');
    currentWork = Promise.all([
      booking.active().runJobs().catch(fail), booking.previousMock()?.runJobs().catch(fail),
    ]).then(() => {})
      .finally(() => { currentWork = undefined; });
  }
}, 250);
let mailWork: Promise<void> | undefined;
const mailTimer = appBase ? setInterval(() => {
  const smtp = integrations.smtp();
  if (!smtp || mailWork) return;
  let transport: Awaited<ReturnType<typeof smtpTransport>> | undefined;
  mailWork = booking.active().deliverNotifications(async message => {
    transport ??= await smtpTransport(smtp.connection, smtp.managed);
    await transport.sendMail(bookingEmail(message, smtp.connection.from, appBase));
  }, appBase, invoiceIssuer(), process.env.AGENCY_OPERATIONS_EMAIL).catch(() => app.log.error('Notification delivery failed'))
    .finally(() => {
      transport?.close();
      mailWork = undefined;
    });
}, 5000) : undefined;
let calendarWork: Promise<void> | undefined;
const calendarTimer = setInterval(() => {
  const engine = booking.active();
  try { engine.scanDepartures(); }
  catch { app.log.error('Departure readiness scan failed'); }
  calendarWork ??= engine.reconcileCalendars().catch(() => app.log.error('Calendar reconciliation failed'))
    .finally(() => { calendarWork = undefined; });
}, 60_000);

async function shutdown(): Promise<void> {
  clearInterval(refreshTimer);
  clearInterval(workTimer);
  clearInterval(calendarTimer);
  if (mailTimer) clearInterval(mailTimer);
  await app.close();
  await currentWork;
  await calendarWork;
  await mailWork;
  await refresh;
  await booking.close();
}

process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
