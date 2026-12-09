import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BookingError, type CalendarAdapter, type CalendarEvent, type Catalogue, type Interval, type SheetsAdapter } from './contracts.ts';

import type { GoogleCredentials } from './integration-settings.ts';

export class GoogleMcp implements SheetsAdapter, CalendarAdapter {
  #client: Client;
  readonly invite?: NonNullable<CalendarAdapter['invite']>;

  constructor(client: Client, invitations = false) {
    this.#client = client;
    if (invitations) this.invite = async (calendarId, id, { start, end }, email) => {
      await this.#call('invite_to_engagement', { calendarId, id, start, end, email });
    };
  }

  static async connect(credentials: string | GoogleCredentials, spreadsheetId: string, calendarDelegate?: string): Promise<GoogleMcp> {
    const client = new Client({ name: 'booking-engine', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./google-mcp-server.ts', import.meta.url))],
      env: { GOOGLE_CREDENTIALS_PATH: typeof credentials === 'string' ? credentials : '',
        GOOGLE_SERVICE_ACCOUNT_JSON: typeof credentials === 'string' ? '' : JSON.stringify(credentials),
        GOOGLE_MASTER_SPREADSHEET_ID: spreadsheetId, GOOGLE_CALENDAR_DELEGATE_EMAIL: calendarDelegate ?? '' },
      stderr: 'ignore',
    });
    try {
      await client.connect(transport, { timeout: 10_000 });
      return new GoogleMcp(client, Boolean(calendarDelegate));
    } catch {
      await client.close();
      throw new Error('Google MCP failed to start. Check the credential file and configuration');
    }
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async #call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const reply = await this.#client.callTool({ name, arguments: args }, undefined, { timeout: 25_000 });
    const part = Array.isArray(reply.content) && reply.content.find(item => item.type === 'text');
    if (!part || typeof part.text !== 'string') throw new Error('Unexpected Google MCP response');
    const value = JSON.parse(part.text);
    if (reply.isError) throw new BookingError(value.status === 409 ? 409 : 503, value.message);
    return value as T;
  }

  identity() { return this.#call<string>('google_identity'); }
  loadCatalogue() { return this.#call<Catalogue>('load_catalogue'); }
  connection(calendarId: string) {
    return this.#call<{ readable: boolean; writable: boolean }>('calendar_connection', { calendarId });
  }
  freeBusy(calendarIds: string[], interval: Interval) {
    return this.#call<Record<string, Interval[] | null>>('get_free_busy', {
      calendarIds, start: interval.start, end: interval.end,
    });
  }
  changes(calendarId: string, token?: string) {
    return this.#call<{ token: string; changed: boolean }>('calendar_changes', { calendarId, token });
  }
  listEngagements(calendarId: string, interval: Interval) {
    return this.#call<CalendarEvent[]>('list_engagements', { calendarId, start: interval.start, end: interval.end });
  }
  async createProvisional(calendarId: string, event: CalendarEvent): Promise<void> {
    const { id, start, end, metadata } = event;
    await this.#call('create_provisional_engagement', { calendarId, id, start, end, metadata });
  }
  async confirm(calendarId: string, id: string, details?: CalendarEvent['details']): Promise<void> {
    await this.#call('confirm_engagement', { calendarId, id, details });
  }
  async cancel(calendarId: string, id: string): Promise<void> {
    await this.#call('cancel_engagement', { calendarId, id });
  }
}
