import { Temporal } from '@js-temporal/polyfill';
import { BookingError, overlaps, type CalendarAdapter, type CalendarEvent, type Interval } from './contracts.ts';
import type { GoogleRequest } from './google-sheets.ts';

type Boundary = { dateTime?: string; date?: string; timeZone?: string };
type Attendee = { email?: string; displayName?: string; optional?: boolean; resource?: boolean;
  responseStatus?: string; comment?: string; additionalGuests?: number };
type GoogleEvent = {
  id: string; etag?: string; start?: Boundary; end?: Boundary; status?: string; transparency?: string;
  extendedProperties?: { private?: Record<string, string> };
  attendees?: Attendee[]; attendeesOmitted?: boolean; organizer?: { email?: string };
  summary?: string; description?: string;
};
type EventPage = { items?: GoogleEvent[]; nextPageToken?: string; timeZone: string; accessRole: string };
const root = 'https://www.googleapis.com/calendar/v3/calendars/';
const source = 'travel-booking-engine';
const provisionalSummary = 'Provisional tour reservation';
const privateAccess = { visibility: 'private', guestsCanInviteOthers: false, guestsCanModify: false };
const iso = (time: number) => new Date(time).toISOString();

export function googleStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as { response?: { status?: number } }).response?.status
    ?? (error instanceof BookingError ? error.status : undefined);
}

function eventTime(boundary: Boundary | undefined, zone: string): number {
  if (boundary?.dateTime) {
    const value = boundary.dateTime;
    if (/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return Temporal.Instant.from(value).epochMilliseconds;
    return Temporal.PlainDateTime.from(value).toZonedDateTime(boundary.timeZone ?? zone).epochMilliseconds;
  }
  if (boundary?.date) {
    return Temporal.PlainDate.from(boundary.date).toZonedDateTime(boundary.timeZone ?? zone).epochMilliseconds;
  }
  throw new Error('Google Calendar returned an incomplete busy event');
}

export class GoogleCalendar implements CalendarAdapter {
  #request: GoogleRequest;

  constructor(request: GoogleRequest) {
    this.#request = request;
  }
  #collection(calendarId: string): string {
    return root + encodeURIComponent(calendarId) + '/events';
  }
  #event(calendarId: string, id: string): string {
    return this.#collection(calendarId) + '/' + encodeURIComponent(id);
  }
  async connection(calendarId: string): Promise<{ readable: boolean; writable: boolean }> {
    const url = new URL(this.#collection(calendarId));
    url.searchParams.set('maxResults', '1');
    url.searchParams.set('fields', 'accessRole');
    const { accessRole } = await this.#request<EventPage>(url.href);
    const writable = accessRole === 'owner' || accessRole === 'writer';
    return { readable: writable || accessRole === 'reader', writable };
  }
  async freeBusy(calendarIds: string[], window: Interval): Promise<Record<string, Interval[] | null>> {
    const results: [string, Interval[] | null][] = [];
    for (let offset = 0; offset < calendarIds.length; offset += 50) {
      const batch = calendarIds.slice(offset, offset + 50);
      const response = await this.#request<{ calendars?: Record<string, {
        errors?: unknown[]; busy?: { start: string; end: string }[];
      }> }>('https://www.googleapis.com/calendar/v3/freeBusy', {
        method: 'POST', data: { timeMin: iso(window.start), timeMax: iso(window.end),
          items: batch.map(id => ({ id })), calendarExpansionMax: 50 },
      });
      for (const id of batch) {
        const calendar = response.calendars?.[id];
        const busy = calendar?.busy?.map(item => ({
          start: Temporal.Instant.from(item.start).epochMilliseconds, end: Temporal.Instant.from(item.end).epochMilliseconds,
        }));
        results.push([id, !busy || calendar?.errors?.length || busy.some(item => item.end <= item.start) ? null : busy]);
      }
    }
    return Object.fromEntries(results);
  }

  async changes(calendarId: string, token?: string): Promise<{ token: string; changed: boolean }> {
    try {
      return await this.#changes(calendarId, token);
    } catch (error) {
      if (!token || googleStatus(error) !== 410) throw error;
      return this.#changes(calendarId);
    }
  }
  async #changes(calendarId: string, token?: string): Promise<{ token: string; changed: boolean }> {
    const url = new URL(this.#collection(calendarId));
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('singleEvents', 'false');
    url.searchParams.set('fields', 'accessRole,items(id),nextPageToken,nextSyncToken');
    if (token) url.searchParams.set('syncToken', token);
    const seen = new Set<string>();
    let changed = !token;
    for (;;) {
      const page = await this.#request<{ accessRole: string; items?: unknown[]; nextPageToken?: string; nextSyncToken?: string }>(url.href);
      if (!['writer', 'owner'].includes(page.accessRole)) throw new Error('Calendar write permission missing');
      if (page.items?.length) changed = true;
      if (page.nextSyncToken && !page.nextPageToken) return { token: page.nextSyncToken, changed };
      if (!page.nextPageToken || seen.has(page.nextPageToken)) throw new Error('Invalid Calendar sync pagination');
      seen.add(page.nextPageToken);
      url.searchParams.set('pageToken', page.nextPageToken);
    }
  }
  async listEngagements(calendarId: string, window: Interval, resource?: { key: string; id: string }): Promise<CalendarEvent[]> {
    const url = new URL(this.#collection(calendarId));
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'false');
    url.searchParams.set('timeMin', iso(Math.floor(window.start / 1000) * 1000));
    url.searchParams.set('timeMax', iso(Math.ceil(window.end / 1000) * 1000));
    const fields = resource ? 'id,start,end,status,transparency,extendedProperties/private' : 'id,start,end,status,transparency';
    url.searchParams.set('fields', 'timeZone,accessRole,nextPageToken,items(' + fields + ')');
    if (resource) url.searchParams.set('privateExtendedProperty', resource.key + '=' + resource.id);
    const events: CalendarEvent[] = [];
    const seenPages = new Set<string>();
    for (;;) {
      const page = await this.#request<EventPage>(url.href);
      if (!['writer', 'owner'].includes(page.accessRole) || !page.timeZone) {
        throw new Error('Google Calendar write permission or timezone could not be determined');
      }
      for (const item of page.items ?? []) {
        if (item.status === 'cancelled' || item.transparency === 'transparent') continue;
        if (resource && (item.extendedProperties?.private?.source !== source
          || item.extendedProperties.private[resource.key] !== resource.id)) continue;
        const event = { id: item.id, start: eventTime(item.start, page.timeZone), end: eventTime(item.end, page.timeZone) };
        if (!event.id || event.end <= event.start) throw new Error('Google Calendar returned an invalid event');
        if (overlaps(event, window)) events.push(event);
      }
      if (!page.nextPageToken) return events;
      if (seenPages.has(page.nextPageToken)) throw new Error('Repeated Google Calendar page token');
      seenPages.add(page.nextPageToken);
      url.searchParams.set('pageToken', page.nextPageToken);
    }
  }
  async #owned(calendarId: string, id: string): Promise<GoogleEvent> {
    const event = await this.#request<GoogleEvent>(this.#event(calendarId, id));
    if (event.extendedProperties?.private?.source !== source || !event.etag) {
      throw new BookingError(409, 'Calendar event cannot be verified as engine-owned');
    }
    return event;
  }
  async createProvisional(calendarId: string, event: CalendarEvent, details?: CalendarEvent['details']): Promise<void> {
    try {
      await this.#request(this.#collection(calendarId), {
        method: 'POST',
        data: {
          id: event.id, summary: details?.summary ?? provisionalSummary, transparency: 'opaque', status: 'tentative',
          ...(details && { description: details.description, ...privateAccess }),
          start: { dateTime: iso(event.start) }, end: { dateTime: iso(event.end) },
          extendedProperties: { private: { source, booking_status: 'HOLD_PENDING_SYNC', ...event.metadata } },
        },
      });
    } catch (error) {
      if (googleStatus(error) !== 409) throw error;
      const existing = await this.#owned(calendarId, event.id);
      if (eventTime(existing.start, 'UTC') !== event.start || eventTime(existing.end, 'UTC') !== event.end) {
        throw new BookingError(409, 'Calendar event already exists with a different interval');
      }
    }
  }
  async backfillPrivateProvisional(calendarId: string, event: CalendarEvent, details: NonNullable<CalendarEvent['details']>): Promise<void> {
    const existing = await this.#owned(calendarId, event.id);
    if (existing.status !== 'tentative' || existing.extendedProperties?.private?.booking_status !== 'HOLD_PENDING_SYNC'
      || existing.summary !== provisionalSummary || existing.description || existing.attendees?.length || existing.attendeesOmitted
      || eventTime(existing.start, 'UTC') !== event.start || eventTime(existing.end, 'UTC') !== event.end) return;
    try {
      await this.#request(this.#event(calendarId, event.id), {
        method: 'PATCH', headers: { 'If-Match': existing.etag! },
        data: { ...details, ...privateAccess },
      });
    } catch (error) {
      if (googleStatus(error) !== 412) throw error;
    }
  }
  async confirm(calendarId: string, id: string, details?: CalendarEvent['details'], privateBooking = false): Promise<void> {
    const event = await this.#owned(calendarId, id);
    if (privateBooking && event.status === 'confirmed' && event.summary === details?.summary
      && event.description === details?.description) return;
    await this.#request(this.#event(calendarId, id), {
      method: 'PATCH', headers: { 'If-Match': event.etag! },
      data: {
        status: 'confirmed', summary: details?.summary ?? 'Confirmed tour reservation', description: details?.description,
        ...(privateBooking && privateAccess),
        extendedProperties: { private: { ...event.extendedProperties?.private, booking_status: 'CONFIRMED' } },
      },
    });
  }
  async invite(calendarId: string, id: string, interval: Interval, email: string): Promise<void> {
    return this.inviteMany(calendarId, id, interval, [email], false);
  }
  async inviteMany(calendarId: string, id: string, interval: Interval, emails: string[], allowOrganizer = true): Promise<void> {
    const event = await this.#owned(calendarId, id);
    if (event.status !== 'confirmed' || event.extendedProperties?.private?.booking_status !== 'CONFIRMED'
      || eventTime(event.start, 'UTC') !== interval.start || eventTime(event.end, 'UTC') !== interval.end) {
      throw new BookingError(409, 'Calendar event changed before the invitation could be sent');
    }
    const organizer = event.organizer?.email?.toLowerCase();
    const recipients = [...new Set(emails.map(email => email.toLowerCase()))];
    if ((!allowOrganizer && organizer && recipients.includes(organizer)) || event.attendeesOmitted) {
      throw new BookingError(409, 'Use a separate booking calendar and ensure its attendee list is accessible');
    }
    const attendees = event.attendees ?? [];
    const added = recipients.filter(email => email !== organizer && !attendees.some(attendee => attendee.email?.toLowerCase() === email));
    if (!added.length) return;
    const url = new URL(this.#event(calendarId, id));
    url.searchParams.set('sendUpdates', 'all');
    await this.#request(url.href, {
      method: 'PATCH', headers: { 'If-Match': event.etag! },
      data: {
        attendees: [
          ...attendees.map(({ email, displayName, optional, resource, responseStatus, comment, additionalGuests }) =>
            ({ email, displayName, optional, resource, responseStatus, comment, additionalGuests })),
          ...added.map(email => ({ email })),
        ],
      },
    });
  }
  async cancel(calendarId: string, id: string): Promise<void> {
    try {
      const event = await this.#owned(calendarId, id);
      const url = new URL(this.#event(calendarId, id));
      if (event.attendees?.length || event.attendeesOmitted) url.searchParams.set('sendUpdates', 'all');
      await this.#request(url.href, { method: 'DELETE', headers: { 'If-Match': event.etag! } });
    } catch (error) {
      if (![404, 410].includes(googleStatus(error) ?? 0)) throw error;
    }
  }
}
