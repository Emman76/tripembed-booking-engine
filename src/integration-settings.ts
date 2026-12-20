import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ConciergeConfig } from './concierge.ts';
import { BookingError } from './contracts.ts';
import type { GoogleAccountConnection, GoogleAccountDraft } from './google-agency.ts';
import type { MailConnection, MailProtocol, SmtpConnection, mailInput } from './mail-connection.ts';

export const googleCredentialInput = z.object({
  type: z.literal('service_account'),
  client_email: z.email().max(254),
  private_key: z.string().max(8000).regex(/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----\s*$/),
});
export type GoogleCredentials = z.infer<typeof googleCredentialInput>;
type GoogleConnection = { spreadsheetId: string; delegateEmail?: string; credentials: GoogleCredentials };

const modelId = z.string().trim().max(150).regex(/^~?[\w.-]+\/[\w.:-]+$/);
export const conciergeInput = z.object({
  enabled: z.boolean(),
  apiKey: z.string().trim().max(512).regex(/^\S*$/).optional(),
  model: z.union([modelId, z.literal('')]),
  fallbackModel: z.union([modelId, z.literal('')]).optional(),
  monthlyBudget: z.number().positive().max(10000),
  maxRequestCost: z.number().positive().max(10000),
}).strict().refine(value => value.maxRequestCost <= value.monthlyBudget && (!value.enabled || Boolean(value.model)));
export const googleInput = z.object({
  spreadsheetId: z.string().trim().regex(/^[A-Za-z0-9_-]{10,150}$/),
  delegateEmail: z.union([z.email().max(254), z.literal('')]).optional(),
  credentials: googleCredentialInput.optional(),
}).strict();

type MailSetting = { enabled: boolean; connection?: MailConnection };
type State = {
  concierge?: { enabled: boolean; connection: ConciergeConfig };
  plannerEnabled?: boolean;
  google?: GoogleConnection;
  googleAccount?: GoogleAccountConnection;
  mail?: Partial<Record<MailProtocol, MailSetting>>;
};
type LegacyGoogle = { spreadsheetId: string; credentialPath: string; delegateEmail?: string };

export class IntegrationSettings {
  private readonly file: string;
  private readonly keyFile: string;
  private state: State;
  readonly activeGoogle?: GoogleConnection | LegacyGoogle;

  get activeGoogleAccount() { return this.state.googleAccount; }

  private readonly legacyConcierge?: ConciergeConfig;
  private readonly legacySmtp?: SmtpConnection;

  constructor(directory: string, legacyConcierge?: ConciergeConfig, legacyGoogle?: LegacyGoogle, legacySmtp?: SmtpConnection) {
    this.legacyConcierge = legacyConcierge;
    this.legacySmtp = legacySmtp;
    mkdirSync(directory, { recursive: true });
    this.file = join(directory, 'integration-settings.enc');
    this.keyFile = join(directory, 'integration-settings.key');
    this.state = existsSync(this.file) ? this.read() : {};
    this.activeGoogle = this.state.google ?? legacyGoogle;
  }

  private read(): State {
    const [nonce, tag, encrypted] = readFileSync(this.file, 'utf8').split('.');
    const decipher = createDecipheriv('aes-256-gcm', readFileSync(this.keyFile), Buffer.from(nonce, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8')) as State;
  }

  private save(state: State) {
    if (!existsSync(this.keyFile)) writeFileSync(this.keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', readFileSync(this.keyFile), nonce);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
    const temporary = this.file + '.tmp';
    writeFileSync(temporary, [nonce, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.'), { mode: 0o600 });
    renameSync(temporary, this.file);
    this.state = state;
  }

  concierge() {
    return this.state.concierge?.connection ?? this.legacyConcierge;
  }

  conciergeEnabled() {
    return this.state.concierge?.enabled ?? Boolean(this.legacyConcierge);
  }

  plannerEnabled() {
    return this.state.plannerEnabled === true;
  }

  setPlannerEnabled(enabled: boolean) {
    this.save({ ...this.state, plannerEnabled: enabled });
  }

  private mailSetting(protocol: MailProtocol): MailSetting {
    return this.state.mail?.[protocol] ?? { enabled: protocol === 'smtp' && Boolean(this.legacySmtp),
      connection: protocol === 'smtp' ? this.legacySmtp : undefined };
  }

  smtp() {
    const { enabled, connection } = this.mailSetting('smtp');
    if (enabled && connection?.protocol === 'smtp') return { connection, managed: Boolean(this.state.mail?.smtp) };
  }

  private mailSummary(protocol: MailProtocol) {
    const { enabled, connection } = this.mailSetting(protocol);
    return { enabled, host: connection?.host ?? '', port: connection?.port ?? (protocol === 'smtp' ? 587 : 993),
      security: connection?.security ?? (protocol === 'smtp' ? 'starttls' : 'tls'), username: connection?.username ?? '',
      from: connection?.protocol === 'smtp' ? connection.from : '', hasPassword: Boolean(connection?.password) };
  }

  summary() {
    const concierge = this.concierge();
    const google = this.state.google ?? this.activeGoogle;
    return {
      planner: { enabled: this.plannerEnabled() },
      concierge: { enabled: this.conciergeEnabled(), hasKey: Boolean(concierge?.apiKey),
        model: concierge?.models[0] ?? '', fallbackModel: concierge?.models[1] ?? '',
        monthlyBudget: concierge?.monthlyBudget ?? 10, maxRequestCost: concierge?.maxRequestCost ?? 0.05 },
      googleAccount: this.state.googleAccount && { email: this.state.googleAccount.email,
        spreadsheetId: this.state.googleAccount.spreadsheetId, calendarId: this.state.googleAccount.calendarId,
        pendingRestart: false },
      google: { spreadsheetId: google?.spreadsheetId ?? '', delegateEmail: google?.delegateEmail ?? '',
        hasCredentials: Boolean(google), pendingRestart: Boolean(this.state.google && this.activeGoogle !== this.state.google) },
      mail: { smtp: this.mailSummary('smtp'), imap: this.mailSummary('imap') },
    };
  }

  async saveMail(input: z.infer<typeof mailInput>, verify: (connection: MailConnection) => Promise<void>) {
    const protocol = input.enabled ? input.connection.protocol : input.protocol;
    const previous = this.state.mail?.[protocol];
    const existing = this.mailSetting(protocol).connection;
    let connection = existing;
    if (input.enabled) {
      const draft = input.connection;
      const sameLogin = existing && (['host', 'port', 'security', 'username'] as const)
        .every(field => existing[field] === draft[field]);
      const password = draft.username ? draft.password || (sameLogin ? existing.password : undefined) : undefined;
      if (draft.username && !password) throw new BookingError(400, 'Enter the mail account password for this connection');
      connection = { ...draft, password };
      await verify(connection);
    }
    if (previous !== this.state.mail?.[protocol]) throw new BookingError(409, 'Mail settings changed. Reload and try again');
    this.save({ ...this.state, mail: { ...this.state.mail, [protocol]: { enabled: input.enabled, connection } } });
  }

  saveConcierge(input: z.infer<typeof conciergeInput>) {
    const apiKey = input.apiKey || this.concierge()?.apiKey || '';
    if (input.enabled && !apiKey) throw new BookingError(400, 'Enter an OpenRouter API key before enabling the concierge');
    const models = [...new Set([input.model, input.fallbackModel].filter((model): model is string => Boolean(model)))];
    this.save({ ...this.state, concierge: { enabled: input.enabled, connection: {
      apiKey, models, monthlyBudget: input.monthlyBudget, maxRequestCost: input.maxRequestCost,
    } } });
  }

  checkAccountDraft(draft: GoogleAccountDraft): void {
    const previous = this.state.googleAccount;
    if (this.activeGoogle || this.state.google) throw new BookingError(409, 'Use a separate instance for the single-calendar connection');
    if (previous && (previous.spreadsheetId !== draft.spreadsheetId || previous.calendarId !== draft.calendarId)) {
      throw new BookingError(409, 'Use the same spreadsheet and calendar when reconnecting');
    }
  }

  checkGoogleAccount(connection: GoogleAccountConnection): void {
    this.checkAccountDraft(connection);
    if (this.state.googleAccount && this.state.googleAccount.email !== connection.email) {
      throw new BookingError(409, 'Reconnect with the original Google account');
    }
  }

  saveGoogleAccount(connection: GoogleAccountConnection): void {
    this.checkGoogleAccount(connection);
    this.save({ ...this.state, googleAccount: connection });
  }

  async saveGoogle(input: z.infer<typeof googleInput>, check: (settings: GoogleConnection) => Promise<void>) {
    if (this.state.googleAccount) throw new BookingError(409, 'This agency is set up to connect through its Google account');
    const previous = this.state.google;
    const existing = previous ?? this.activeGoogle;
    if (this.activeGoogle && this.activeGoogle.spreadsheetId !== input.spreadsheetId) {
      throw new BookingError(409, 'Use a separate agency instance to connect a different spreadsheet');
    }
    const credentials = input.credentials ?? (existing && 'credentials' in existing ? existing.credentials : undefined)
      ?? (existing && 'credentialPath' in existing
        ? googleCredentialInput.parse(JSON.parse(readFileSync(existing.credentialPath, 'utf8'))) : undefined);
    if (!credentials) throw new BookingError(400, 'Upload the Google service-account JSON file');
    const candidate = { spreadsheetId: input.spreadsheetId, credentials, delegateEmail: input.delegateEmail || undefined };
    await check(candidate);
    if (this.state.googleAccount || previous !== this.state.google) throw new BookingError(409, 'Google settings changed. Reload the form and try again');
    this.save({ ...this.state, google: candidate });
  }
}

