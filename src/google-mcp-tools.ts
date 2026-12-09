import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { googleStatus, GoogleCalendar } from './google-calendar.ts';
import { GoogleSheets } from './google-sheets.ts';

const interval = { start: z.number().int(), end: z.number().int() };
const calendar = { calendarId: z.string().min(1) };
const target = { ...calendar, id: z.string().min(1) };
const details = z.object({ summary: z.string(), description: z.string() });

async function result(action: () => Promise<unknown>) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await action() ?? null) }] };
  } catch (error) {
    const status = googleStatus(error);
    const category = status === 401 ? 'authentication failed' : status === 403 ? 'access denied'
      : status === 404 ? 'resource not found' : status === 429 ? 'quota exceeded' : 'operation failed';
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({
      status, message: 'Google integration ' + category,
    }) }] };
  }
}

export function googleTools(sheets: GoogleSheets, calendars: GoogleCalendar, identity: string, invitations = false) {
  const mcp = new McpServer({ name: 'agency-google', version: '1.0.0' });
  mcp.registerTool('google_identity', {}, () => result(async () => identity));
  mcp.registerTool('load_catalogue', {}, () => result(() => sheets.loadCatalogue()));
  mcp.registerTool('calendar_connection', { inputSchema: calendar },
    input => result(() => calendars.connection(input.calendarId)));
  mcp.registerTool('get_free_busy', { inputSchema: { calendarIds: z.array(z.string().min(1)).max(1000), ...interval } },
    ({ calendarIds, ...window }) => result(() => calendars.freeBusy(calendarIds, window)));
  mcp.registerTool('calendar_changes', { inputSchema: { ...calendar, token: z.string().min(1).optional() } },
    ({ calendarId, token }) => result(() => calendars.changes(calendarId, token)));
  mcp.registerTool('list_engagements', { inputSchema: { ...calendar, ...interval } },
    ({ calendarId, ...window }) => result(() => calendars.listEngagements(calendarId, window)));
  mcp.registerTool('create_provisional_engagement', {
    inputSchema: { ...target, ...interval, metadata: z.record(z.string(), z.string()).optional() },
  }, ({ calendarId, ...event }) => result(() => calendars.createProvisional(calendarId, event)));
  mcp.registerTool('confirm_engagement', { inputSchema: { ...target, details: details.optional() } },
    input => result(() => calendars.confirm(input.calendarId, input.id, input.details)));
  if (invitations) mcp.registerTool('invite_to_engagement', { inputSchema: { ...target, ...interval, email: z.email() } },
    ({ calendarId, id, start, end, email }) => result(() => calendars.invite(calendarId, id, { start, end }, email)));
  mcp.registerTool('cancel_engagement', { inputSchema: target },
    input => result(() => calendars.cancel(input.calendarId, input.id)));
  return mcp;
}
