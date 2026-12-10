import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Temporal } from '@js-temporal/polyfill';
import { migrateDatabase } from './database.ts';
import { AdminSessionStore } from './admin-session-store.ts';
import type { SiteAppearance } from './appearance.ts';
import { normalizeMobile } from './customer.ts';
import { invoiceNumber, renderInvoice, type InvoiceDetails, type InvoiceIssuer } from './invoice.ts';
import { defaultInvoiceSettings, invoiceAmounts, invoiceTemplate, type InvoiceSettings, type InvoiceTemplate } from './invoice-settings.ts';
import {
  candidates, date, departureOn, getTour, guideLanguages, instant, MINUTE, quoteTerms, resourceUnavailable, tripFor, validateCatalogue,
} from './catalogue.ts';
import {
  BookingError, overlaps, type Assignment, type CalendarAdapter, type CalendarEvent,
  type BookingPreferences, type Catalogue, type Customer, type Interval, type QuoteTerms, type Receipt, type Selection, type SheetsAdapter,
  type Tour, type Trip,
} from './contracts.ts';

type Status = 'HOLD_PENDING_SYNC' | 'AWAITING_DEPOSIT' | 'CONFIRMED' | 'EXPIRED' | 'EXCEPTION';
type Sync = 'PENDING' | 'PROVISIONAL' | 'CONFIRMED' | 'CLEANUP_PENDING' | 'CLEANED' | 'CONFLICT' | 'ERROR';
type JobKind = 'SYNC' | 'CONFIRM' | 'CLEANUP' | 'RECOVER';
type Booking = { id: string; quote_id: string; status: Status; sync_status: Sync; deadline: number; reason: string | null };
type QuoteRow = { id: string; expires_at: number; selection: string; trip: string; terms: string };
type AssignmentRow = { id: string; booking_id: string; generation: number; active: number; payload: string };
type Invoice = { id: number; booking_id: string; amount: number; currency: string };
type Job = { id: number; assignment_id: string; kind: JobKind; attempts: number };
type Payment = { payment_id: string; invoice_id: number; received_at: number; timing: 'TIMELY' | 'LATE' | 'ADDITIONAL' };
type Notification = { id: number; booking_id: string; kind: 'INVOICE' | 'CONFIRMED' | 'EXCEPTION'; attempts: number };
type CalendarInvitationJob = { assignment_id: string; attempts: number };
type OperationsAlert = { id: number; booking_id: string; audience: 'AGENCY' | 'CUSTOMER'; subject: string; message: string; attempts: number };
type Schedule = Pick<QuoteRow, 'selection' | 'trip'>;
type Reschedule = Schedule & { booking_id: string; original_id: string; replacement_id: string; actor: string; reason: string };
type StoredCustomer = Omit<Customer, 'mobile'> & Partial<Pick<Customer, 'mobile'>>;
export type OutgoingMessage = { id: string; recipient: string; subject: string; text: string;
  attachment?: { filename: string; content: Uint8Array } };
type Options = { path?: string; clock?: () => number; staleMinutes?: number };

const iso = (ms: number) => new Date(ms).toISOString();
const resourceKeys = (assignment: Assignment) =>
  [`driver:${assignment.driver.id}`, `guide:${assignment.guide.id}`, `vehicle:${assignment.vehicle.id}`];

export class BookingEngine {
  readonly adminSessions: AdminSessionStore;
  private db: DatabaseSync;
  private calendar: CalendarAdapter;
  private clock: () => number;
  private staleMinutes: number;
  private tokenKey: string;
  private working = false;
  private refreshing?: Promise<string>;
  private reconciling = false;

  constructor(calendar: CalendarAdapter, options: Options = {}) {
    this.calendar = calendar;
    this.clock = options.clock ?? Date.now;
    this.staleMinutes = options.staleMinutes ?? 15;
    this.db = new DatabaseSync(options.path ?? ':memory:');
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    try {
      migrateDatabase(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.adminSessions = new AdminSessionStore(this.db, this.clock);
    this.run('INSERT OR IGNORE INTO engine_settings VALUES (?, ?)', 'token_hmac_key', randomBytes(32).toString('hex'));
    this.tokenKey = this.get<{ value: string }>('SELECT value FROM engine_settings WHERE name = ?', 'token_hmac_key')!.value;
  }

  close(): void {
    this.db.close();
  }

  replaceCalendar(calendar: CalendarAdapter): void {
    this.calendar = calendar;
  }

  hasBooking(id: string): boolean {
    return Boolean(this.get('SELECT 1 FROM bookings WHERE id = ?', id));
  }

  hasQuote(id: string): boolean {
    return Boolean(this.get('SELECT 1 FROM quotes WHERE id = ?', id));
  }

  replayMockQuote(token: string, submitted: Customer) {
    const quoteId = this.authorize('quote', token);
    const quote = this.get<Pick<QuoteRow, 'expires_at'>>('SELECT expires_at FROM quotes WHERE id = ?', quoteId);
    if (!quote || quote.expires_at <= this.clock()) throw new BookingError(409, 'Quote expired');
    const booking = this.bookingForQuote(quoteId);
    if (!booking) throw new BookingError(409, 'The catalogue connection changed. Request a fresh quote');
    return this.replayAcceptance(booking, { ...submitted, mobile: normalizeMobile(submitted.mobile) });
  }

  siteAppearance(): SiteAppearance | null {
    const saved = this.get<{ value: string }>('SELECT value FROM engine_settings WHERE name = ?', 'site_appearance');
    return saved ? JSON.parse(saved.value) as SiteAppearance : null;
  }

  saveSiteAppearance(settings: SiteAppearance, actor: string): void {
    this.transaction(() => {
      this.run(`INSERT INTO engine_settings(name, value) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value`, 'site_appearance', JSON.stringify(settings));
      this.audit(actor, 'Booking site appearance saved', 'success');
    });
  }

  invoiceConfiguration(): InvoiceSettings {
    const row = this.get<{ value: string }>('SELECT value FROM engine_settings WHERE name = ?', 'invoice_settings');
    return row ? JSON.parse(row.value) as InvoiceSettings : defaultInvoiceSettings;
  }

  invoiceReferenceCurrency(): string | null {
    const row = this.get<{ currency: string }>("SELECT json_extract(payload, '$.currency') AS currency FROM reference_snapshot WHERE singleton = 1");
    return row?.currency ?? null;
  }

  saveInvoiceConfiguration(settings: InvoiceSettings, actor: string): void {
    this.transaction(() => {
      this.run(`INSERT INTO engine_settings VALUES ('invoice_settings', ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value`, JSON.stringify(settings));
      this.audit(actor, 'Invoice settings saved', 'success');
    });
  }

  private get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private run(sql: string, ...args: SQLInputValue[]): void {
    this.db.prepare(sql).run(...args);
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  refresh(adapter: SheetsAdapter): Promise<string> {
    this.refreshing ??= this.publishSnapshot(adapter).then(revision => {
      this.recordCheck('sheets', 'current', true);
      return revision;
    }).catch(error => {
      this.recordCheck('sheets', 'refresh failed', false);
      throw error;
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  async refreshConnection(adapter: SheetsAdapter): Promise<string> {
    await this.refreshing?.catch(() => {});
    return this.refresh(adapter);
  }

  private async publishSnapshot(adapter: SheetsAdapter): Promise<string> {
    const data = validateCatalogue(await adapter.loadCatalogue());
    if (this.calendarInvitationsEnabled && data.resources.some(resource => resource.active && !resource.email)) {
      throw new Error('Active drivers and guides need email addresses for Calendar invitations');
    }
    this.run(`INSERT INTO reference_snapshot VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET published_at = excluded.published_at, payload = excluded.payload`,
    this.clock(), JSON.stringify(data));
    return data.revision;
  }

  integrationSnapshot() {
    const row = this.get<{ published_at: number; payload: string }>('SELECT * FROM reference_snapshot WHERE singleton = 1');
    if (!row) return { revision: null, published_at: null, stale: true, resources: [] };
    const catalogue = JSON.parse(row.payload) as Catalogue;
    return {
      revision: catalogue.revision, published_at: iso(row.published_at),
      stale: this.clock() - row.published_at > this.staleMinutes * MINUTE,
      resources: catalogue.resources.filter(resource => resource.active)
        .map(({ id, role, calendar_id }) => ({ id, role, calendar_id })),
    };
  }

  recordCheck(name: string, status: string, successful: boolean): void {
    const now = this.clock();
    this.run(`INSERT INTO integration_checks VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status,
      succeeded_at = COALESCE(excluded.succeeded_at, integration_checks.succeeded_at)`,
    name, now, successful ? now : null, status);
  }

  connectionChecks() {
    const views = this.db.prepare('SELECT * FROM integration_checks').all() as {
      name: string; checked_at: number; succeeded_at: number | null; status: string;
    }[];
    return Object.fromEntries(views.map(row => [row.name, {
      checked_at: iso(row.checked_at), succeeded_at: row.succeeded_at === null ? null : iso(row.succeeded_at),
      status: row.status,
    }]));
  }

  audit(actor: string, action: string, outcome: string): void {
    this.run('INSERT INTO admin_audit(at, actor, action, outcome) VALUES (?, ?, ?, ?)', this.clock(), actor, action, outcome);
  }

  recentAudit() {
    return this.db.prepare('SELECT at, actor, action, outcome FROM admin_audit ORDER BY id DESC LIMIT 20').all()
      .map(row => ({ at: iso(Number(row.at)), actor: String(row.actor), action: String(row.action), outcome: String(row.outcome) }));
  }

  retryJobs(): number {
    const syncJobs = Number(this.db.prepare('UPDATE jobs SET run_after = ? WHERE finished = 0 AND attempts > 0 AND run_after > ?')
      .run(this.clock(), this.clock()).changes);
    const invitations = this.calendarInvitationsEnabled ? Number(this.db.prepare(`UPDATE calendar_invitation_jobs
      SET status = 'PENDING', attempts = 0, run_after = ? WHERE status = 'FAILED'
      OR (status = 'PENDING' AND attempts > 0 AND run_after > ?)`).run(this.clock(), this.clock()).changes) : 0;
    return syncJobs + invitations;
  }

  get calendarInvitationsEnabled(): boolean {
    return Boolean(this.calendar.invite || this.calendar.inviteTogether);
  }

  async deliverNotifications(send: (message: OutgoingMessage) => Promise<void>, base: string, issuer: InvoiceIssuer,
    agencyEmail?: string): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM notifications WHERE status = 'PENDING' AND run_after <= ? ORDER BY id LIMIT 20")
      .all(this.clock()) as Notification[];
    for (const row of rows) {
      const booking = this.booking(row.booking_id);
      const recipient = row.kind === 'EXCEPTION' ? agencyEmail : this.customer(booking.id)?.email;
      const closedUnpaid = row.kind === 'INVOICE'
        && (booking.status === 'EXPIRED' || this.cancellation(booking.id)) && !this.payment(booking.id);
      if (!recipient || closedUnpaid) {
        this.run("UPDATE notifications SET status = 'SKIPPED' WHERE id = ?", row.id);
        continue;
      }
      const link = new URL('/book', base);
      link.hash = new URLSearchParams({ booking_id: booking.id, token: this.token('booking', booking.id) }).toString();
      const subjects = { INVOICE: 'Your tour deposit invoice', CONFIRMED: 'Your tour booking is confirmed',
        EXCEPTION: 'A tour booking needs review' };
      const text = row.kind === 'EXCEPTION'
        ? 'Booking ' + booking.id + ' requires agency review. ' + (booking.reason ?? '')
        : 'Booking ' + booking.id + '\n\n' + (row.kind === 'INVOICE' ? 'Your deposit invoice is attached.' : subjects[row.kind] + '.')
          + '\n\nView your booking: ' + link.href;
      try {
        const message: OutgoingMessage = { id: 'booking-' + row.id, recipient, subject: subjects[row.kind], text };
        if (row.kind === 'INVOICE') {
          const invoice = this.invoiceData(booking);
          message.attachment = { filename: invoiceNumber(invoice.id) + '.pdf', content: await renderInvoice(invoice, issuer) };
        }
        await send(message);
        this.run("UPDATE notifications SET status = 'SENT' WHERE id = ?", row.id);
      } catch {
        this.run("UPDATE notifications SET status = ?, attempts = attempts + 1, run_after = ? WHERE id = ?",
          row.attempts >= 4 ? 'FAILED' : 'PENDING', this.clock() + (2 ** row.attempts) * MINUTE, row.id);
      }
    }
    const alerts = this.db.prepare("SELECT * FROM operations_alerts WHERE status = 'PENDING' AND run_after <= ? ORDER BY id LIMIT 20")
      .all(this.clock()) as OperationsAlert[];
    for (const row of alerts) {
      const recipient = row.audience === 'AGENCY' ? agencyEmail : this.customer(row.booking_id)?.email;
      if (!recipient || (row.audience === 'CUSTOMER' && this.cancellation(row.booking_id))) {
        this.run("UPDATE operations_alerts SET status = 'SKIPPED' WHERE id = ?", row.id);
        continue;
      }
      try {
        await send({ id: 'operations-' + row.id, recipient, subject: row.subject, text: row.message });
        this.run("UPDATE operations_alerts SET status = 'SENT' WHERE id = ?", row.id);
      } catch {
        this.run("UPDATE operations_alerts SET status = ?, attempts = attempts + 1, run_after = ? WHERE id = ?",
          row.attempts >= 4 ? 'FAILED' : 'PENDING', this.clock() + 2 ** row.attempts * MINUTE, row.id);
      }
    }
  }

  private queueOperationsAlert(bookingId: string, key: string, audience: OperationsAlert['audience'],
    subject: string, message: string): void {
    this.run(`INSERT OR IGNORE INTO operations_alerts(dedupe_key, booking_id, audience, subject, message, run_after)
      VALUES (?, ?, ?, ?, ?, ?)`, key, bookingId, audience, subject, message, this.clock());
  }

  scanDepartures(): void {
    const rows = this.db.prepare("SELECT * FROM bookings WHERE status = 'CONFIRMED'").all() as Booking[];
    for (const booking of rows) {
      if (this.pendingReschedule(booking.id)) continue;
      const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
      const schedule = this.schedule(booking.id, quote);
      const trip = JSON.parse(schedule.trip) as Trip;
      const terms = JSON.parse(quote.terms) as QuoteTerms;
      const hours = (trip.departure - this.clock()) / (60 * MINUTE);
      if (hours <= 0 || hours > 168) continue;
      const band = hours <= 24 ? 24 : hours <= 48 ? 48 : 168;
      const key = booking.id + ':' + trip.departure + ':' + band;
      const ready = this.readiness(booking.id, terms);
      if (ready.length) this.queueOperationsAlert(booking.id, 'readiness:' + key, 'AGENCY',
        'Upcoming tour needs a readiness check', 'Booking ' + booking.id + '\n' + ready.join('\n'));
      this.queueOperationsAlert(booking.id, 'reminder:' + key, 'CUSTOMER',
        'Your upcoming tour', terms.tour_name + ' departs ' + new Intl.DateTimeFormat('en-GB', {
          dateStyle: 'long', timeStyle: 'short', timeZone: trip.zone,
        }).format(trip.departure) + ' (' + trip.zone + '). Reference ' + booking.id + '.');
    }
  }

  private readiness(id: string, terms: QuoteTerms): string[] {
    return [
      ...(!this.customer(id)?.pickup ? ['Pickup details have not been entered.'] : []),
      ...(!terms.itinerary.length ? ['The booked itinerary is empty.'] : []),
    ];
  }

  operations(includeCustomerMobile = false) {
    const rows = this.db.prepare(`SELECT bookings.*, calendar_issues.issue, calendar_issues.detected_at
      FROM bookings LEFT JOIN calendar_issues ON bookings.id = calendar_issues.booking_id
      WHERE bookings.status != 'EXPIRED' OR calendar_issues.issue IS NOT NULL ORDER BY bookings.deadline DESC LIMIT 100`)
      .all() as (Booking & { issue: string | null; detected_at: number | null })[];
    return rows.map(row => {
      const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', row.quote_id)!;
      const trip = JSON.parse(this.schedule(row.id, quote).trip) as Trip;
      const terms = JSON.parse(quote.terms) as QuoteTerms;
      const invitation = this.get<{ status: string }>('SELECT status FROM calendar_invitation_jobs WHERE assignment_id = ?',
        this.currentAssignment(row.id).id);
      return {
        ...this.publicBooking(row), tour: terms.tour_name, departure: iso(trip.departure), return_at: iso(trip.return_at),
        issue: row.issue, detected_at: row.detected_at === null ? null : iso(row.detected_at),
        ...(includeCustomerMobile && { customer_mobile: this.customer(row.id)?.mobile }),
        reschedule_pending: Boolean(this.pendingReschedule(row.id)),
        readiness: row.status === 'CONFIRMED' && trip.departure > this.clock() ? this.readiness(row.id, terms) : [],
        calendar_invitation_status: invitation?.status,
      };
    });
  }

  cancelBooking(id: string, actor: string, reason: string, approveRefund: boolean) {
    return this.transaction(() => {
      const booking = this.booking(id);
      if (this.cancellation(id)) return this.publicBooking(booking);
      if (this.pendingReschedule(id)) throw new BookingError(409, 'Wait for the current reschedule to finish');
      if (booking.status === 'EXPIRED') throw new BookingError(409, 'Expired holds cannot be cancelled');
      const paid = Boolean(this.payment(id));
      if (paid && !approveRefund) throw new BookingError(409, 'Approve the refund before cancelling a paid booking');
      const assignment = this.currentAssignment(id);
      if (assignment.active) this.release(assignment);
      const sync = assignment.active ? 'CLEANUP_PENDING' : booking.sync_status;
      this.run('UPDATE bookings SET status = ?, sync_status = ?, reason = NULL WHERE id = ?', 'EXCEPTION', sync, id);
      this.run('INSERT INTO booking_cancellations VALUES (?, ?, ?, ?, ?, NULL)', id, actor, reason,
        this.clock(), paid ? 'APPROVED' : 'NOT_REQUIRED');
      this.run('DELETE FROM calendar_issues WHERE booking_id = ?', id);
      this.audit(actor, 'Booking cancelled', id);
      return this.publicBooking(this.booking(id));
    });
  }

  recordRefund(id: string, actor: string, reference: string) {
    return this.transaction(() => {
      const booking = this.booking(id);
      const cancellation = this.cancellation(id);
      if (!cancellation || cancellation.refund_state !== 'APPROVED') {
        if (cancellation?.refund_reference === reference) return this.publicBooking(booking);
        throw new BookingError(409, 'No approved refund is pending');
      }
      this.run("UPDATE booking_cancellations SET refund_state = 'RECORDED', refund_reference = ? WHERE booking_id = ?", reference, id);
      this.audit(actor, 'Manual refund recorded', id);
      return this.publicBooking(booking);
    });
  }

  approveRefund(id: string, actor: string) {
    return this.transaction(() => {
      const booking = this.booking(id);
      if (!this.cancellation(id) || !this.payment(id)) throw new BookingError(409, 'No cancelled paid booking found');
      this.run("UPDATE booking_cancellations SET refund_state = 'APPROVED' WHERE booking_id = ? AND refund_state = 'NOT_REQUIRED'", id);
      this.audit(actor, 'Refund approved', id);
      return this.publicBooking(booking);
    });
  }

  private pendingReschedule(id: string) {
    return this.get<Reschedule>('SELECT * FROM reschedules WHERE booking_id = ?', id);
  }

  private schedule(id: string, fallback: Schedule): Schedule {
    return this.get<Schedule>('SELECT selection, trip FROM booking_schedule WHERE booking_id = ?', id) ?? fallback;
  }

  async reschedule(id: string, departure: string, actor: string, reason: string) {
    const booking = this.booking(id);
    if (booking.status !== 'CONFIRMED' || this.pendingReschedule(id)) {
      throw new BookingError(409, 'A confirmed booking without a pending change is required');
    }
    const original = this.currentAssignment(id);
    const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
    const choice = JSON.parse(this.schedule(id, quote).selection) as Selection;
    const sameDeparture = instant(departure) === instant(choice.departure);
    const selection = { ...choice, departure };
    const catalogue = this.catalogue();
    const tour = getTour(catalogue, selection.tour_id);
    const trip = tripFor(catalogue, tour, selection);
    if (!sameDeparture) this.checkNotice(tour, trip);
    if (trip.start <= this.clock()) throw new BookingError(409, 'Reservation has already started');
    const existing = JSON.parse(original.payload) as Assignment;
    const options = candidates(catalogue, tour, selection, trip).filter(candidate =>
      !sameDeparture || resourceKeys(candidate).join() !== resourceKeys(existing).join());
    const replacements = await this.free(options, original);
    return this.transaction(() => {
      if (this.booking(id).status !== 'CONFIRMED' || this.pendingReschedule(id)
        || this.currentAssignment(id).id !== original.id || trip.start <= this.clock()) {
        throw new BookingError(409, 'Booking changed while searching for a replacement');
      }
      if (JSON.stringify(this.catalogue()) !== JSON.stringify(catalogue)) {
        throw new BookingError(409, 'Catalogue refreshed. Retry the reschedule');
      }
      const replacement = replacements.find(candidate => !this.reserved(candidate, original.id));
      if (!replacement) throw new BookingError(409, 'No verified replacement is available');
      const generation = this.get<{ generation: number }>('SELECT MAX(generation) AS generation FROM assignments WHERE booking_id = ?', id)!.generation;
      const newId = this.acquire(id, generation + 1, replacement);
      this.run('INSERT INTO reschedules VALUES (?, ?, ?, ?, ?, ?, ?)', id, original.id, newId,
        actor, reason, JSON.stringify(selection), JSON.stringify(trip));
      this.audit(actor, 'Booking reschedule queued', id + ' · ' + reason);
      return { ...this.publicBooking(this.booking(id)), reschedule_pending: true };
    });
  }

  async reconcileCalendars(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const assignments = this.db.prepare(`SELECT assignments.* FROM assignments JOIN bookings ON bookings.id = assignments.booking_id
        WHERE assignments.active = 1 AND assignments.end > ? AND bookings.status IN ('AWAITING_DEPOSIT','CONFIRMED','EXCEPTION')
        AND NOT EXISTS (SELECT 1 FROM reschedules WHERE booking_id = bookings.id)`)
        .all(this.clock()) as AssignmentRow[];
      const updates = new Map<string, { token: string; changed: boolean } | null>();
      if (this.calendar.changes) {
        const ids = new Set(assignments.flatMap(row => this.assignmentCalendars(row)));
        for (const id of ids) {
          const last = this.get<{ token: string }>('SELECT token FROM calendar_cursors WHERE calendar_id = ?', id);
          updates.set(id, await this.calendar.changes(id, last?.token).catch(() => null));
        }
      }
      const retry = new Set<string>();
      for (const row of assignments) {
        const ids = this.assignmentCalendars(row);
        if (ids.every(id => updates.get(id)?.changed === false)
          && !this.get('SELECT 1 FROM calendar_issues WHERE booking_id = ?', row.booking_id)) continue;
        let issue: string | undefined;
        try {
          await this.verifyCalendars(row);
          const booking = this.booking(row.booking_id);
          if (this.calendar.backfillProvisional && booking.status === 'AWAITING_DEPOSIT' && booking.deadline > this.clock()) {
            const { calendarId, event } = this.eventRefs(row)[0];
            await this.calendar.backfillProvisional(calendarId, event);
          }
        } catch (error) {
          issue = error instanceof BookingError && error.status === 409 ? error.message : 'Calendar availability could not be verified';
          if (!(error instanceof BookingError) || error.status !== 409) for (const id of ids) retry.add(id);
        }
        this.transaction(() => {
          if (this.currentAssignment(row.booking_id).id !== row.id || !this.currentAssignment(row.booking_id).active) return;
          if (issue) {
            const previous = this.get<{ issue: string }>('SELECT issue FROM calendar_issues WHERE booking_id = ?', row.booking_id);
            this.run(`INSERT INTO calendar_issues VALUES (?, ?, ?)
              ON CONFLICT(booking_id) DO UPDATE SET detected_at = excluded.detected_at, issue = excluded.issue
              WHERE calendar_issues.issue != excluded.issue`, row.booking_id, this.clock(), issue);
            if (previous?.issue !== issue) this.queueOperationsAlert(row.booking_id, row.booking_id + ':calendar:' + this.clock(), 'AGENCY',
              'Calendar conflict or connection issue', 'Booking ' + row.booking_id + ': ' + issue);
          } else {
            this.run('DELETE FROM calendar_issues WHERE booking_id = ?', row.booking_id);
          }
        });
      }
      this.transaction(() => {
        for (const [id, change] of updates) {
          if (change && !retry.has(id)) this.run(`INSERT INTO calendar_cursors VALUES (?, ?)
            ON CONFLICT(calendar_id) DO UPDATE SET token = excluded.token`, id, change.token);
        }
      });
    } finally {
      this.reconciling = false;
    }
  }

  private catalogue(): Catalogue {
    const row = this.get<{ published_at: number; payload: string }>('SELECT * FROM reference_snapshot WHERE singleton = 1');
    if (!row || this.clock() - row.published_at > this.staleMinutes * MINUTE) {
      throw new BookingError(503, 'Catalogue is unavailable or stale');
    }
    return JSON.parse(row.payload) as Catalogue;
  }

  listTours() {
    const catalogue = this.catalogue();
    const { timezone, currency, tours } = catalogue;
    return {
      timezone, currency,
      today: Temporal.Instant.fromEpochMilliseconds(this.clock()).toZonedDateTimeISO(timezone).toPlainDate().toString(),
      tours: tours.filter(tour => tour.active).map(tour => {
        const { tour_id, name, description, name_id, description_id, nameTranslations, descriptionTranslations,
          duration_minutes, min_guests, max_guests, region } = tour;
        return { tour_id, name, description, name_id, description_id, nameTranslations, descriptionTranslations,
          duration_minutes, min_guests, max_guests, region,
          guide_languages: guideLanguages(catalogue, tour),
          itinerary: catalogue.itinerary.filter(item => item.itinerary_id === tour.itinerary_id)
            .sort((a, b) => a.day - b.day || a.sequence - b.sequence)
            .map(({ day, activity, location }) => ({ day, activity, location })),
        };
      }),
    };
  }

  publicKnowledge() {
    return this.catalogue().knowledge ?? [];
  }

  session(id?: string) {
    if (id) {
      const existing = this.get<{ preferences: string }>('SELECT preferences FROM customer_sessions WHERE id = ? AND expires_at > ?',
        id, this.clock());
      if (!existing) throw new BookingError(404, 'Session expired');
      return { id, preferences: JSON.parse(existing.preferences) as BookingPreferences };
    }
    this.run('DELETE FROM customer_sessions WHERE expires_at <= ?', this.clock());
    const key = randomBytes(24).toString('base64url');
    this.run('INSERT INTO customer_sessions VALUES (?, ?, ?)', key, this.clock() + 30 * MINUTE, '{}');
    return { id: key, preferences: {} as BookingPreferences };
  }

  updateSession(id: string, preferences: BookingPreferences) {
    const session = this.session(id);
    const updated = { ...session.preferences, ...preferences };
    this.run('UPDATE customer_sessions SET preferences = ?, expires_at = ? WHERE id = ?',
      JSON.stringify(updated), this.clock() + 30 * MINUTE, id);
    return { id, preferences: updated };
  }

  reserveInference(monthlyRequests: number): void {
    if (monthlyRequests < 1) throw new BookingError(429, 'Concierge monthly budget reached');
    const month = iso(this.clock()).slice(0, 7);
    this.transaction(() => {
      const row = this.get<{ requests: number }>('SELECT requests FROM inference_budget WHERE month = ?', month);
      if ((row?.requests ?? 0) >= monthlyRequests) throw new BookingError(429, 'Concierge monthly budget reached');
      this.run('INSERT INTO inference_budget VALUES (?, 1) ON CONFLICT(month) DO UPDATE SET requests = requests + 1', month);
    });
  }

  private reserved(assignment: Assignment, ignoreId?: string): boolean {
    return resourceKeys(assignment).some(key => this.get(`SELECT 1 FROM reservations
      WHERE resource_key = ? AND active = 1 AND start < ? AND end > ? AND assignment_id != ?`,
    key, assignment.end, assignment.start, ignoreId ?? ''));
  }

  private async engagements(calendarId: string, window: Interval): Promise<CalendarEvent[]> {
    try {
      return await this.calendar.listEngagements(calendarId, window);
    } catch {
      throw new BookingError(503, 'Calendar availability could not be verified');
    }
  }

  private async free(assignments: Assignment[], ignore?: AssignmentRow,
    cached?: Record<string, Interval[] | null>): Promise<Assignment[]> {
    const results = new Map<string, (Interval & { id?: string })[] | null>(Object.entries(cached ?? {}));
    const ignored = new Set(this.eventIds(ignore));
    const available: Assignment[] = [];
    let unknown = false;
    for (const assignment of assignments) {
      if (this.reserved(assignment, ignore?.id)) continue;
      let busy = false;
      let unverified = false;
      for (const resource of [assignment.driver, assignment.guide]) {
        if (!results.has(resource.calendar_id)) {
          results.set(resource.calendar_id, await this.engagements(resource.calendar_id, assignment).catch(() => null));
        }
        const events = results.get(resource.calendar_id);
        if (!events) unverified = true;
        else if (events.some(event => (!event.id || !ignored.has(event.id)) && overlaps(event, assignment))) {
          busy = true;
          break;
        }
      }
      if (!busy && unverified) unknown = true;
      if (!busy && !unverified) available.push(assignment);
    }
    if (!available.length && unknown) throw new BookingError(503, 'Calendar availability could not be verified');
    return available;
  }

  private checkNotice(tour: Tour, trip: Trip): void {
    if (trip.start <= this.clock() || trip.departure - this.clock() < tour.notice_minutes * MINUTE) {
      throw new BookingError(409, 'Departure is too soon');
    }
  }

  async search(input: Omit<Selection, 'departure'> & { date_from: string; date_to: string }) {
    const catalogue = this.catalogue();
    const tour = getTour(catalogue, input.tour_id);
    const from = date(input.date_from);
    const to = date(input.date_to);
    const span = from.until(to, { largestUnit: 'days' }).days;
    if (span < 0 || span > 30) throw new BookingError(400, 'Search requires a range of up to 31 dates');
    const dates: { date: string; departures: string[] }[] = [];
    const windows: { date: typeof dates[number]; departure: string; assignments: Assignment[] }[] = [];
    for (let i = 0; i <= span; i++) {
      const day = from.add({ days: i });
      const entry = { date: day.toString(), departures: [] as string[] };
      dates.push(entry);
      for (const time of tour.departures) {
        const departure = departureOn(day, time, catalogue.timezone);
        if (departure === undefined) continue;
        const selection = { ...input, departure: iso(departure) };
        try {
          const trip = tripFor(catalogue, tour, selection);
          this.checkNotice(tour, trip);
          if (quoteTerms(catalogue, tour, trip, input.guest_count)) {
            const assignments = candidates(catalogue, tour, selection, trip);
            if (assignments.length) windows.push({ date: entry, departure: selection.departure, assignments });
          }
        } catch (error) {
          if (!(error instanceof BookingError) || error.status !== 409) throw error;
        }
      }
    }
    let cached: Record<string, Interval[] | null> | undefined;
    if (this.calendar.freeBusy && windows.length) {
      const ids = new Set<string>();
      let start = Infinity;
      let end = -Infinity;
      for (const { assignments } of windows) {
        for (const assignment of assignments) {
          ids.add(assignment.driver.calendar_id);
          ids.add(assignment.guide.calendar_id);
          start = Math.min(start, assignment.start);
          end = Math.max(end, assignment.end);
        }
      }
      cached = await this.calendar.freeBusy([...ids], { start, end }).catch(() => {
        throw new BookingError(503, 'Calendar availability could not be verified');
      });
    }
    for (const window of windows) {
      if ((await this.free(window.assignments, undefined, cached)).length) window.date.departures.push(window.departure);
    }
    for (const entry of dates) entry.departures.sort();
    return { timezone: catalogue.timezone, duration_minutes: tour.duration_minutes, dates };
  }

  private token(scope: 'quote' | 'booking', id: string): string {
    return `${id}.${createHmac('sha256', this.tokenKey).update(`${scope}:${id}`).digest('base64url')}`;
  }

  private authorize(scope: 'quote' | 'booking', token: string): string {
    const match = /^([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/.exec(token);
    if (!match || match[0] !== token || !timingSafeEqual(Buffer.from(token), Buffer.from(this.token(scope, match[1])))) {
      throw new BookingError(401, 'Invalid access token');
    }
    return match[1];
  }

  async createQuote(selection: Selection) {
    const catalogue = this.catalogue();
    const tour = getTour(catalogue, selection.tour_id);
    const trip = tripFor(catalogue, tour, selection);
    this.checkNotice(tour, trip);
    const terms = quoteTerms(catalogue, tour, trip, selection.guest_count);
    if (!terms || !(await this.free(candidates(catalogue, tour, selection, trip))).length) {
      throw new BookingError(409, 'Departure is unavailable');
    }
    terms.invoice_amounts = invoiceAmounts(terms.currency, terms.amount, terms.deposit, terms.items!, this.invoiceConfiguration());
    this.checkNotice(tour, trip);
    const id = randomUUID();
    const expiry = Math.min(this.clock() + 10 * MINUTE, trip.start);
    this.run('INSERT INTO quotes VALUES (?, ?, ?, ?, ?)',
      id, expiry, JSON.stringify(selection), JSON.stringify(trip), JSON.stringify(terms));
    return { quote_token: this.token('quote', id), expires_at: iso(expiry), return_at: iso(trip.return_at), ...terms };
  }

  async accept(quoteToken: string, submitted?: Customer) {
    const quoteId = this.authorize('quote', quoteToken);
    const customer = submitted && { ...submitted, mobile: normalizeMobile(submitted.mobile) };
    const row = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', quoteId);
    if (!row || row.expires_at <= this.clock()) throw new BookingError(409, 'Quote expired');
    const previous = this.bookingForQuote(quoteId);
    if (previous) return this.replayAcceptance(previous, customer);
    const selection = JSON.parse(row.selection) as Selection;
    const quotedTrip = JSON.parse(row.trip) as Trip;
    const terms = JSON.parse(row.terms) as QuoteTerms;
    const catalogue = this.catalogue();
    const tour = getTour(catalogue, selection.tour_id);
    const currentTrip = tripFor(catalogue, tour, selection);
    this.checkNotice(tour, currentTrip);
    if (JSON.stringify(currentTrip) !== JSON.stringify(quotedTrip)) {
      throw new BookingError(409, 'Departure schedule changed. Request a fresh quote');
    }
    const available = await this.free(candidates(catalogue, tour, selection, currentTrip));
    return this.transaction(() => {
      if (row.expires_at <= this.clock()) throw new BookingError(409, 'Quote expired');
      const existing = this.bookingForQuote(quoteId);
      if (existing) return this.replayAcceptance(existing, customer);
      this.checkNotice(tour, currentTrip);
      if (JSON.stringify(this.catalogue()) !== JSON.stringify(catalogue)) {
        throw new BookingError(409, 'Catalogue refreshed. Retry acceptance');
      }
      const assignment = available.find(candidate => !this.reserved(candidate));
      if (!assignment) throw new BookingError(409, 'Departure is unavailable');
      const id = randomUUID();
      const deadline = Math.min(this.clock() + terms.hold_minutes * MINUTE, currentTrip.start);
      this.run("INSERT INTO bookings VALUES (?, ?, 'HOLD_PENDING_SYNC', 'PENDING', ?, NULL)", id, quoteId, deadline);
      if (customer) this.run('INSERT INTO booking_customers VALUES (?, ?)', id, JSON.stringify(customer));
      this.acquire(id, 1, assignment);
      return this.accepted(this.booking(id));
    });
  }

  private bookingForQuote(id: string) {
    return this.get<Booking>('SELECT * FROM bookings WHERE quote_id = ?', id);
  }

  private booking(id: string): Booking {
    const booking = this.get<Booking>('SELECT * FROM bookings WHERE id = ?', id);
    if (!booking) throw new BookingError(404, 'Booking not found');
    return booking;
  }

  private accepted(booking: Booking) {
    return { ...this.publicBooking(booking), booking_token: this.token('booking', booking.id) };
  }

  private customer(id: string): StoredCustomer | undefined {
    const row = this.get<{ details: string }>('SELECT details FROM booking_customers WHERE booking_id = ?', id);
    return row && JSON.parse(row.details) as StoredCustomer;
  }

  private replayAcceptance(booking: Booking, submitted?: Customer) {
    const customer = this.customer(booking.id);
    if (customer?.name !== submitted?.name || customer?.email !== submitted?.email || customer?.pickup !== submitted?.pickup
      || customer?.mobile !== submitted?.mobile) {
      throw new BookingError(409, 'Quote has already been accepted with different customer details');
    }
    return this.accepted(booking);
  }

  private invoice(bookingId: string) {
    return this.get<Invoice>('SELECT * FROM invoices WHERE booking_id = ?', bookingId);
  }

  private payment(bookingId: string) {
    return this.get<Payment>(`SELECT payments.* FROM payments JOIN invoices ON invoices.id = payments.invoice_id
      WHERE invoices.booking_id = ? AND timing != 'ADDITIONAL'`, bookingId);
  }

  private cancellation(id: string) {
    return this.get<{ refund_state: string; refund_reference: string | null }>(
      'SELECT refund_state, refund_reference FROM booking_cancellations WHERE booking_id = ?', id);
  }

  private publicBooking(booking: Booking) {
    const invoice = this.invoice(booking.id);
    const payment = this.payment(booking.id);
    const cancellation = this.cancellation(booking.id);
    let status: Status | 'CANCELLED' | 'IN_PROGRESS' | 'COMPLETED' = cancellation ? 'CANCELLED' : booking.status;
    if (status === 'CONFIRMED') {
      const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
      const trip = JSON.parse(this.schedule(booking.id, quote).trip) as Trip;
      if (this.clock() >= trip.return_at) status = 'COMPLETED';
      else if (this.clock() >= trip.departure) status = 'IN_PROGRESS';
    }
    return {
      id: booking.id, status, calendar_status: booking.sync_status,
      deposit_status: payment?.timing ?? 'UNPAID', reason: booking.reason,
      ...(cancellation && { refund_status: cancellation.refund_state === 'NOT_REQUIRED' && payment ? 'REVIEW' : cancellation.refund_state }),
      ...(invoice && { invoice: { id: invoice.id, number: invoiceNumber(invoice.id), amount: invoice.amount,
        currency: invoice.currency, deadline: iso(booking.deadline) } }),
    };
  }

  status(id: string, token: string) {
    if (this.authorize('booking', token) !== id) throw new BookingError(401, 'Invalid access token');
    return this.publicBooking(this.booking(id));
  }

  invoiceDetails(id: string, token: string) {
    if (this.authorize('booking', token) !== id) throw new BookingError(401, 'Invalid access token');
    return this.invoiceData(this.booking(id));
  }

  private invoiceData(booking: Booking): InvoiceDetails {
    const { id } = booking;
    const invoice = this.invoice(id);
    if (!invoice) throw new BookingError(404, 'Deposit invoice has not been issued');
    const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
    const terms = JSON.parse(quote.terms) as QuoteTerms;
    const trip = JSON.parse(this.schedule(id, quote).trip) as Trip;
    const document = this.get<{ template: string }>('SELECT template FROM invoice_documents WHERE invoice_id = ?', invoice.id);
    return {
      id: invoice.id, booking_id: booking.id, amount: invoice.amount, total: terms.invoice_amounts?.total ?? terms.amount,
      currency: invoice.currency, invoiceAmounts: terms.invoice_amounts,
      template: document ? JSON.parse(document.template) as InvoiceTemplate : undefined,
      deadline: iso(booking.deadline), tour: terms.tour_name, terms: terms.terms,
      departure: iso(trip.departure), timezone: trip.zone, customer: this.customer(id),
      payable: booking.status === 'AWAITING_DEPOSIT' && booking.deadline > this.clock() && !this.payment(id),
    };
  }

  private acquire(bookingId: string, generation: number, assignment: Assignment): string {
    const id = randomUUID();
    this.run('INSERT INTO assignments VALUES (?, ?, ?, 1, ?, ?, ?)',
      id, bookingId, generation, assignment.start, assignment.end, JSON.stringify(assignment));
    for (const key of resourceKeys(assignment)) {
      this.run('INSERT INTO reservations VALUES (?, ?, ?, ?, 1)', id, key, assignment.start, assignment.end);
    }
    this.enqueue(id, 'SYNC');
    return id;
  }

  private currentAssignment(id: string): AssignmentRow {
    const pending = this.pendingReschedule(id);
    if (pending) return this.get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', pending.original_id)!;
    return this.get<AssignmentRow>('SELECT * FROM assignments WHERE booking_id = ? ORDER BY active DESC, generation DESC LIMIT 1', id)!;
  }

  private enqueue(assignmentId: string, kind: JobKind): void {
    this.run('INSERT OR IGNORE INTO jobs(assignment_id, kind, run_after) VALUES (?, ?, ?)', assignmentId, kind, this.clock());
  }

  private update(id: string, status: Status, sync: Sync, reason: string | null = null): void {
    this.run('UPDATE bookings SET status = ?, sync_status = ?, reason = ? WHERE id = ?', status, sync, reason, id);
    if (status === 'AWAITING_DEPOSIT' || status === 'CONFIRMED' || status === 'EXCEPTION') {
      this.run('INSERT OR IGNORE INTO notifications(booking_id, kind, run_after) VALUES (?, ?, ?)',
        id, status === 'AWAITING_DEPOSIT' ? 'INVOICE' : status, this.clock());
    }
  }

  private release(row: AssignmentRow): void {
    this.run('UPDATE assignments SET active = 0 WHERE id = ?', row.id);
    this.run('UPDATE reservations SET active = 0 WHERE assignment_id = ?', row.id);
    this.enqueue(row.id, 'CLEANUP');
  }

  recordPayment(receipt: Receipt, expectedBookingId?: string) {
    const time = instant(receipt.received_at);
    if (time > this.clock()) throw new BookingError(400, 'Receipt cannot be in the future');
    return this.transaction(() => {
      const invoice = this.get<Invoice>('SELECT * FROM invoices WHERE id = ?', receipt.invoice_id);
      if (!invoice) throw new BookingError(404, 'Invoice not found');
      if (expectedBookingId && expectedBookingId !== invoice.booking_id) throw new BookingError(409, 'Payment booking differs from invoice');
      if (invoice.amount !== receipt.amount || invoice.currency !== receipt.currency) {
        throw new BookingError(409, 'Payment differs from invoice');
      }
      const existing = this.get<Payment>('SELECT * FROM payments WHERE payment_id = ?', receipt.payment_id);
      if (existing) {
        if (existing.invoice_id !== invoice.id || existing.received_at !== time) {
          throw new BookingError(409, 'Payment ID is already in use');
        }
        return this.publicBooking(this.booking(invoice.booking_id));
      }
      const booking = this.booking(invoice.booking_id);
      const assignment = this.currentAssignment(booking.id);
      const previous = this.payment(booking.id);
      const timing = previous ? 'ADDITIONAL' : time <= booking.deadline ? 'TIMELY' : 'LATE';
      this.run('INSERT INTO payments VALUES (?, ?, ?, ?)', receipt.payment_id, invoice.id, time, timing);
      if (timing === 'ADDITIONAL') return this.publicBooking(booking);
      const cancellation = this.cancellation(booking.id);
      if (cancellation) {
        this.update(booking.id, 'EXCEPTION', booking.sync_status, 'Deposit received after cancellation and requires staff review');
        return this.publicBooking(this.booking(booking.id));
      }
      if (timing === 'LATE') {
        if (assignment.active) this.release(assignment);
        const sync = assignment.active ? 'CLEANUP_PENDING' : booking.sync_status;
        this.update(booking.id, 'EXCEPTION', sync, 'Late deposit requires staff review');
      } else if (booking.status === 'EXPIRED') {
        this.enqueue(assignment.id, 'RECOVER');
      } else if (booking.status === 'AWAITING_DEPOSIT') {
        this.enqueue(assignment.id, 'CONFIRM');
      }
      return this.publicBooking(this.booking(booking.id));
    });
  }

  private expire(): void {
    this.transaction(() => {
      const eligible = this.db.prepare(`SELECT * FROM bookings WHERE deadline <= ?
        AND status IN ('AWAITING_DEPOSIT', 'HOLD_PENDING_SYNC')`).all(this.clock()) as Booking[];
      for (const booking of eligible) {
        if (this.payment(booking.id)?.timing === 'TIMELY') continue;
        this.release(this.currentAssignment(booking.id));
        this.update(booking.id, 'EXPIRED', 'CLEANUP_PENDING');
      }
    });
  }

  async runJobs(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      this.expire();
      for (let count = 0; count < 100; count++) {
        const job = this.get<Job>('SELECT * FROM jobs WHERE finished = 0 AND run_after <= ? ORDER BY id LIMIT 1', this.clock());
        if (!job) break;
        const row = this.get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', job.assignment_id)!;
        try {
          await this.process(job, row);
          this.run('UPDATE jobs SET finished = 1 WHERE id = ?', job.id);
        } catch (error) {
          this.handleJobFailure(job, row, error);
        }
      }
      await this.runCalendarInvitations();
    } finally {
      this.working = false;
    }
  }

  private eventIds(row?: AssignmentRow): string[] {
    if (!row) return [];
    const prefix = row.id.replaceAll('-', '');
    return [prefix + 'd', prefix + 'e'];
  }

  private eventRefs(row: AssignmentRow, staged?: Schedule) {
    const assignment = JSON.parse(row.payload) as Assignment;
    const quote = this.get<QuoteRow>(`SELECT quotes.* FROM quotes JOIN bookings ON bookings.quote_id = quotes.id
      WHERE bookings.id = ?`, row.booking_id)!;
    const schedule = staged ?? this.schedule(row.booking_id, quote);
    const selection = JSON.parse(schedule.selection) as Selection;
    const terms = JSON.parse(quote.terms) as QuoteTerms;
    const trip = JSON.parse(schedule.trip) as Trip;
    const customer = this.customer(row.booking_id);
    const pickup = customer?.pickup;
    return [assignment.driver, assignment.guide].map(resource => ({
      calendarId: resource.calendar_id,
      email: resource.email,
      event: { id: `${row.id.replaceAll('-', '')}${resource.role === 'driver' ? 'd' : 'e'}`,
        start: assignment.start, end: assignment.end,
        metadata: { booking_id: row.booking_id, tour_id: selection.tour_id, resource_id: resource.id, resource_role: resource.role,
          ...(this.calendar.inviteTogether && { assigned_driver: assignment.driver.calendar_id, assigned_guide: assignment.guide.calendar_id }) },
        details: {
          summary: row.booking_id + ' | ' + terms.tour_name,
          description: [
            ...(this.calendar.inviteTogether ? ['Tour: ' + terms.tour_name] : []),
            'Departure: ' + iso(trip.departure), 'Return: ' + iso(trip.return_at),
            'Guests: ' + selection.guest_count, 'Guide language: ' + selection.guide_language,
            'Vehicle: ' + assignment.vehicle.id,
            ...(this.calendar.inviteTogether ? [
              'Assigned driver: ' + (assignment.driver.email ?? assignment.driver.id),
              'Assigned guide: ' + (assignment.guide.email ?? assignment.guide.id),
            ] : ['Assigned role: ' + resource.role]),
            ...(pickup ? ['Pickup: ' + pickup] : []),
            ...(this.calendar.inviteTogether && customer ? ['Customer: ' + customer.name,
              'Mobile: ' + customer.mobile, 'Email: ' + customer.email] : []),
            ...terms.itinerary.map(item => 'Day ' + (item.day + 1) + ' · ' + item.activity + ' · ' + item.location
              + (this.calendar.inviteTogether && item.instructions ? ' · ' + item.instructions : '')),
          ].join('\n'),
        } },
    }));
  }

  private assignmentCalendars(row: AssignmentRow): string[] {
    const { driver, guide } = JSON.parse(row.payload) as Assignment;
    return [driver.calendar_id, guide.calendar_id];
  }

  private async verifyCalendars(row: AssignmentRow, ignore?: AssignmentRow): Promise<void> {
    const ignored = new Set(this.eventIds(ignore));
    for (const { calendarId, event } of this.eventRefs(row)) {
      const events = await this.engagements(calendarId, event);
      if (!events.some(candidate => candidate.id === event.id && candidate.start === event.start && candidate.end === event.end)) {
        throw new BookingError(409, 'Provisional event is missing or was edited');
      }
      if (events.some(candidate => candidate.id !== event.id && !ignored.has(candidate.id) && overlaps(candidate, event))) {
        throw new BookingError(409, 'Calendar conflict detected');
      }
    }
  }

  private verifyResourceLeave(row: AssignmentRow): void {
    const snapshot = this.get<{ payload: string }>('SELECT payload FROM reference_snapshot WHERE singleton = 1');
    if (!snapshot) return;
    const { resources, timezone } = JSON.parse(snapshot.payload) as Catalogue;
    const assignment = JSON.parse(row.payload) as Assignment;
    for (const assigned of [assignment.driver, assignment.guide]) {
      const current = resources.find(resource => resource.id === assigned.id);
      if (current && resourceUnavailable(current, assignment, timezone)) {
        throw new BookingError(409, 'Assigned ' + assigned.role + ' is marked unavailable');
      }
    }
  }

  private async process(job: Job, row: AssignmentRow): Promise<void> {
    if (job.kind === 'CLEANUP') {
      for (const { calendarId, event } of this.eventRefs(row)) await this.calendar.cancel(calendarId, event.id);
      this.transaction(() => {
        const booking = this.booking(row.booking_id);
        if (this.currentAssignment(booking.id).id === row.id && booking.sync_status === 'CLEANUP_PENDING') {
          this.update(booking.id, booking.status, 'CLEANED', booking.reason);
        }
      });
      return;
    }
    if (job.kind === 'RECOVER') {
      await this.recover(row);
      return;
    }
    const booking = this.booking(row.booking_id);
    if (!row.active) return;
    const pending = this.pendingReschedule(row.booking_id);
    if (job.kind === 'SYNC' && pending?.replacement_id === row.id) {
      await this.syncReschedule(row, pending);
      return;
    }
    if (job.kind === 'SYNC' && booking.status === 'HOLD_PENDING_SYNC') {
      this.verifyResourceLeave(row);
      for (const { calendarId, event } of this.eventRefs(row)) await this.calendar.createProvisional(calendarId, event);
      await this.verifyCalendars(row);
      this.transaction(() => {
        const current = this.booking(booking.id);
        if (current.status !== 'HOLD_PENDING_SYNC') return;
        this.verifyResourceLeave(row);
        const paid = this.payment(booking.id)?.timing === 'TIMELY';
        if (!paid && current.deadline <= this.clock()) {
          this.release(row);
          this.update(booking.id, 'EXPIRED', 'CLEANUP_PENDING');
          return;
        }
        const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
        const terms = JSON.parse(quote.terms) as QuoteTerms;
        const issued = this.db.prepare('INSERT INTO invoices(booking_id, amount, currency) VALUES (?, ?, ?) ON CONFLICT(booking_id) DO NOTHING RETURNING id')
          .get(booking.id, terms.invoice_amounts?.deposit ?? terms.deposit, terms.invoice_amounts?.currency ?? terms.currency);
        if (issued) this.run('INSERT INTO invoice_documents VALUES (?, ?)', Number(issued.id),
          JSON.stringify(invoiceTemplate(this.invoiceConfiguration())));
        this.update(booking.id, 'AWAITING_DEPOSIT', 'PROVISIONAL');
        if (paid) this.enqueue(row.id, 'CONFIRM');
      });
    } else if (job.kind === 'CONFIRM' && booking.status === 'AWAITING_DEPOSIT') {
      await this.verifyCalendars(row);
      this.verifyResourceLeave(row);
      const assignment = JSON.parse(row.payload) as Assignment;
      if (assignment.start <= this.clock()) {
        throw new BookingError(409, 'Reservation has already started');
      }
      for (const { calendarId, event } of this.eventRefs(row)) await this.calendar.confirm(calendarId, event.id, event.details);
      this.transaction(() => {
        if (this.booking(booking.id).status === 'AWAITING_DEPOSIT') {
          this.update(booking.id, 'CONFIRMED', 'CONFIRMED');
          this.queueCalendarInvitations(row.id);
        }
      });
    }
  }

  private async syncReschedule(row: AssignmentRow, pending: Reschedule): Promise<void> {
    const original = this.currentAssignment(row.booking_id);
    this.verifyResourceLeave(row);
    const events = this.eventRefs(row, pending);
    for (const { calendarId, event } of events) await this.calendar.createProvisional(calendarId, event);
    await this.verifyCalendars(row, original);
    this.verifyResourceLeave(row);
    for (const { calendarId, event } of events) await this.calendar.confirm(calendarId, event.id, event.details);
    this.transaction(() => {
      if (this.pendingReschedule(row.booking_id)?.replacement_id !== row.id) return;
      this.run(`INSERT INTO booking_schedule VALUES (?, ?, ?) ON CONFLICT(booking_id)
        DO UPDATE SET selection = excluded.selection, trip = excluded.trip`, row.booking_id, pending.selection, pending.trip);
      this.release(original);
      this.run('DELETE FROM reschedules WHERE booking_id = ?', row.booking_id);
      this.queueCalendarInvitations(row.id);
      this.run('DELETE FROM calendar_issues WHERE booking_id = ?', row.booking_id);
      this.run("UPDATE operations_alerts SET status = 'SKIPPED' WHERE booking_id = ? AND status = 'PENDING'", row.booking_id);
      this.audit(pending.actor, 'Booking rescheduled', row.booking_id + ' · ' + pending.reason);
    });
  }

  private queueCalendarInvitations(assignmentId: string): void {
    if (this.calendarInvitationsEnabled) this.run('INSERT OR IGNORE INTO calendar_invitation_jobs(assignment_id, run_after) VALUES (?, ?)',
      assignmentId, this.clock());
  }

  private async runCalendarInvitations(): Promise<void> {
    const invite = this.calendar.invite?.bind(this.calendar);
    const inviteTogether = this.calendar.inviteTogether?.bind(this.calendar);
    if (!invite && !inviteTogether) return;
    const jobs = this.db.prepare(`SELECT assignment_id, attempts FROM calendar_invitation_jobs
      WHERE status = 'PENDING' AND run_after <= ? ORDER BY run_after LIMIT 20`).all(this.clock()) as CalendarInvitationJob[];
    for (const job of jobs) {
      const row = this.get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', job.assignment_id)!;
      if (!row.active || this.booking(row.booking_id).status !== 'CONFIRMED') {
        this.run("UPDATE calendar_invitation_jobs SET status = 'SKIPPED' WHERE assignment_id = ?", row.id);
        continue;
      }
      try {
        const resources = this.eventRefs(row);
        if (resources.every(({ event }) => event.end <= this.clock())) {
          this.run("UPDATE calendar_invitation_jobs SET status = 'SKIPPED' WHERE assignment_id = ?", row.id);
          continue;
        }
        const recipients: string[] = [];
        for (const { calendarId, event, email } of resources) {
          if (this.booking(row.booking_id).status !== 'CONFIRMED') break;
          const recipient = email ?? this.catalogue().resources.find(resource =>
            resource.id === event.metadata.resource_id && resource.calendar_id === calendarId)?.email;
          if (!recipient) throw new Error('Assigned staff email missing');
          if (inviteTogether) recipients.push(recipient);
          else await invite!(calendarId, event.id, { start: event.start, end: event.end }, recipient);
        }
        if (inviteTogether && recipients.length === resources.length && this.booking(row.booking_id).status === 'CONFIRMED') {
          const { event } = resources[0];
          await inviteTogether(event.id, event, recipients);
        }
        const status = this.booking(row.booking_id).status === 'CONFIRMED' ? 'SENT' : 'SKIPPED';
        this.run('UPDATE calendar_invitation_jobs SET status = ? WHERE assignment_id = ?', status, row.id);
      } catch {
        const failure = job.attempts >= 2;
        this.transaction(() => {
          this.run('UPDATE calendar_invitation_jobs SET status = ?, attempts = attempts + 1, run_after = ? WHERE assignment_id = ?',
            failure ? 'FAILED' : 'PENDING', this.clock() + 2 ** job.attempts * MINUTE, row.id);
          if (failure) this.queueOperationsAlert(row.booking_id, 'calendar-invite:' + row.id, 'AGENCY',
            'Staff Calendar invitations need attention', 'Booking ' + row.booking_id + ' has a failed Calendar invitation.');
        });
      }
    }
  }

  private async recover(row: AssignmentRow): Promise<void> {
    const booking = this.booking(row.booking_id);
    if (booking.status !== 'EXPIRED' || this.payment(booking.id)?.timing !== 'TIMELY') return;
    for (const { calendarId, event } of this.eventRefs(row)) await this.calendar.cancel(calendarId, event.id);
    const original = JSON.parse(row.payload) as Assignment;
    const catalogue = this.catalogue();
    const quote = this.get<QuoteRow>('SELECT * FROM quotes WHERE id = ?', booking.quote_id)!;
    const selection = JSON.parse(quote.selection) as Selection;
    const tour = getTour(catalogue, selection.tour_id);
    const trip = tripFor(catalogue, tour, selection);
    if (trip.start !== original.start || trip.end !== original.end || trip.start <= this.clock()) {
      throw new BookingError(409, 'The original departure cannot be recovered');
    }
    const valid = candidates(catalogue, tour, selection, trip)
      .filter(assignment => resourceKeys(assignment).join('|') === resourceKeys(original).join('|'));
    const [assignment] = await this.free(valid);
    this.transaction(() => {
      if (this.booking(booking.id).status !== 'EXPIRED') return;
      if (!assignment || this.reserved(assignment) || assignment.start <= this.clock()) {
        throw new BookingError(409, 'The original assignment is no longer available');
      }
      this.acquire(booking.id, row.generation + 1, assignment);
      this.update(booking.id, 'HOLD_PENDING_SYNC', 'PENDING');
    });
  }

  private handleJobFailure(job: Job, row: AssignmentRow, error: unknown): void {
    const conflict = error instanceof BookingError && [404, 409].includes(error.status);
    if (!conflict && job.attempts < 2) {
      this.run('UPDATE jobs SET attempts = attempts + 1, run_after = ? WHERE id = ?',
        this.clock() + 1000 * 2 ** job.attempts, job.id);
      return;
    }
    this.transaction(() => {
      this.run('UPDATE jobs SET finished = 1 WHERE id = ?', job.id);
      const booking = this.booking(row.booking_id);
      const pending = this.pendingReschedule(row.booking_id);
      if (job.kind === 'SYNC' && pending?.replacement_id === row.id) {
        this.release(row);
        this.run('DELETE FROM reschedules WHERE booking_id = ?', row.booking_id);
        this.audit(pending.actor, 'Reschedule failed; original assignment retained', row.booking_id);
        return;
      }
      if (this.currentAssignment(booking.id).id !== row.id) return;
      if (job.kind === 'CLEANUP') {
        this.update(booking.id, booking.status, 'ERROR', booking.reason ?? 'Calendar cleanup needs review');
      } else if (job.kind === 'RECOVER' || booking.status !== 'EXPIRED') {
        const paid = this.payment(booking.id)?.timing === 'TIMELY';
        const release = job.kind === 'SYNC' && !paid;
        if (release) this.release(row);
        const reason = conflict ? error.message : 'Calendar synchronization needs review';
        this.update(booking.id, 'EXCEPTION', release ? 'CLEANUP_PENDING' : conflict ? 'CONFLICT' : 'ERROR', reason);
      }
    });
  }
}
