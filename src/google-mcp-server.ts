import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { JWT } from 'google-auth-library';
import { GoogleCalendar } from './google-calendar.ts';
import { GoogleSheets, type GoogleRequest } from './google-sheets.ts';
import { googleTools } from './google-mcp-tools.ts';

const path = process.env.GOOGLE_CREDENTIALS_PATH;
const spreadsheet = process.env.GOOGLE_MASTER_SPREADSHEET_ID;
const delegate = process.env.GOOGLE_CALENDAR_DELEGATE_EMAIL;
const inline = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
if ((!path && !inline) || !spreadsheet) throw new Error('Set Google service account and spreadsheet ID');
const { client_email, private_key } = JSON.parse(inline || readFileSync(path!, 'utf8'));
if (typeof client_email !== 'string' || typeof private_key !== 'string') {
  throw new Error('Expected service account credential file');
}
const sheetsAuth = new JWT({ email: client_email, key: private_key,
  scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
const calendarAuth = new JWT({ email: client_email, key: private_key, subject: delegate || undefined,
  scopes: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.events.freebusy'] });
function request(auth: JWT): GoogleRequest {
  return async <T>(url: string, options?: Parameters<GoogleRequest>[1]) =>
    (await auth.request<T>({ url, timeout: 10_000, ...options })).data;
}

const server = googleTools(new GoogleSheets(request(sheetsAuth), spreadsheet), new GoogleCalendar(request(calendarAuth)),
  client_email, Boolean(delegate));
await server.connect(new StdioServerTransport());
