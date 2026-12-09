import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { MockCalendar, MockSheets, sampleCatalogue } from '../src/mock.ts';
import { BookingError, type CalendarEvent, type Selection } from '../src/contracts.ts';

const now = Date.parse('2030-01-30T00:00:00Z');
const selection = { tour_id: 'T001', departure: '2030-01-31T00:00:00.000Z', guest_count: 2, guide_language: 'English' };
const search = { tour_id: 'T001', guest_count: 2, guide_language: 'English', date_from: '2030-01-31', date_to: '2030-01-31' };
const departure = Date.parse(selection.departure);
const interval = { start: departure, end: departure + 60_000 };
const operator = 'mock-operator-token-for-tests';
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

class FlakyCalendar extends MockCalendar {
  failures = 0;

  override async createProvisional(id: string, event: CalendarEvent): Promise<void> {
    if (id === 'mock-guide' && this.failures > 0) {
      this.failures--;
      throw new Error('Mock guide calendar write failed');
    }
    await super.createProvisional(id, event);
  }
}

async function setup(t: TestContext, calendar = new MockCalendar()) {
  let clock = now;
  const engine = new BookingEngine(calendar, { clock: () => clock, staleMinutes: 120 });
  const sheets = new MockSheets();
  t.after(() => { engine.close(); calendar.close(); });
  await engine.refresh(sheets);
  return { engine, calendar, sheets, clock: () => clock, advance: (target: number) => { clock = target; } };
}

async function accept(engine: BookingEngine, choice: Selection = selection) {
  const quote = await engine.createQuote(choice);
  return engine.accept(quote.quote_token);
}

function invoiceFor(engine: BookingEngine, booking: Awaited<ReturnType<typeof accept>>) {
  const invoice = engine.status(booking.id, booking.booking_token).invoice;
  assert.ok(invoice);
  return invoice;
}

function receipt(invoice: ReturnType<typeof invoiceFor>, received_at: string, payment_id = 'payment-1') {
  return { payment_id, invoice_id: invoice.id, amount: invoice.amount, currency: invoice.currency, received_at };
}

test('invalid snapshots preserve prices, pricing priority wins, and quote terms survive refresh', async t => {
  const { engine, sheets } = await setup(t);
  const data = sampleCatalogue();
  data.revision = 'new-prices';
  data.prices.push({ ...data.prices[0], rule_id: 'priority-rule', priority: 2, base: 900_000 });
  sheets.data = data;
  await engine.refresh(sheets);
  const quote = await engine.createQuote(selection);
  assert.equal(quote.rule_id, 'priority-rule');
  assert.equal(quote.amount, 1_000_000);
  assert.equal(quote.deposit, 250_000);
  assert.equal((await engine.createQuote({ ...selection, tour_id: 'T002' })).policy_id, 'P002');

  data.prices.push({ ...data.prices[2], rule_id: 'invalid-tie' });
  await assert.rejects(engine.refresh(sheets), /Overlapping equal-priority/);
  assert.equal((await engine.createQuote(selection)).rule_id, 'priority-rule');

  data.prices = [];
  data.revision = 'no-new-prices';
  await engine.refresh(sheets);
  assert.deepEqual((await engine.search(search)).dates[0].departures, []);
  await assert.rejects(engine.createQuote(selection), { status: 409 });
  const booking = await engine.accept(quote.quote_token);
  await engine.runJobs();
  assert.equal(invoiceFor(engine, booking).amount, 250_000);
});

test('multi-day duty spans a month boundary, allows overnight rest and requires day-two coverage', async t => {
  const { engine, sheets, calendar } = await setup(t);
  const choice = { ...selection, tour_id: 'T002' };
  const query = { ...search, tour_id: 'T002' };
  const quote = await engine.createQuote(choice);
  assert.equal(quote.return_at, '2030-02-01T10:00:00.000Z');
  const overnight = { start: departure + 14 * 3_600_000, end: departure + 15 * 3_600_000 };
  await calendar.createProvisional('mock-driver', { id: 'overnight', ...overnight });
  assert.deepEqual((await engine.search(query)).dates[0].departures, []);
  await calendar.cancel('mock-driver', 'overnight');
  assert.deepEqual((await engine.search(query)).dates[0].departures, [selection.departure]);
  const data = sampleCatalogue();
  const secondDay = (new Date('2030-02-01').getUTCDay() || 7);
  data.resources[1].roster = data.resources[1].roster.filter(window => window.weekday !== secondDay);
  sheets.data = data;
  await engine.refresh(sheets);
  assert.deepEqual((await engine.search(query)).dates[0].departures, []);
});

test('unavailable dates block either role, allow replacements and cover the full multi-day trip', async t => {
  const { engine, sheets } = await setup(t);
  const quote = await engine.createQuote(selection);
  const data = sampleCatalogue();
  const [driver, guide] = data.resources;
  guide.unavailable = [{ from: '2030-02-01', through: '2030-02-02' }];
  sheets.data = data;
  await engine.refresh(sheets);
  assert.ok((await engine.search(search)).dates[0].departures.length);
  assert.deepEqual((await engine.search({ ...search, tour_id: 'T002' })).dates[0].departures, []);
  driver.unavailable = [{ from: '2030-01-31', through: '2030-02-01' }];
  await engine.refresh(sheets);
  assert.deepEqual((await engine.search(search)).dates[0].departures, []);
  await assert.rejects(engine.accept(quote.quote_token), { status: 409 });
  data.resources.push({ ...driver, id: 'D002', calendar_id: 'alternate-driver', unavailable: undefined });
  await engine.refresh(sheets);
  assert.ok((await engine.search(search)).dates[0].departures.length);
  assert.deepEqual((await engine.search({ ...search, tour_id: 'T002' })).dates[0].departures, []);

  driver.unavailable = undefined;
  guide.unavailable = [{ from: '2030-01-30', through: '2030-01-30' }];
  await engine.refresh(sheets);
  // Preparation starts on January 30 in UTC, but it is already January 31 in Bali.
  const booking = await engine.accept(quote.quote_token);
  guide.unavailable = [{ from: '2030-01-31', through: '2030-01-31' }];
  await engine.refresh(sheets);
  assert.deepEqual((await engine.search(search)).dates[0].departures, []);
  await engine.runJobs();
  const status = engine.status(booking.id, booking.booking_token);
  assert.equal(status.status, 'EXCEPTION');
  assert.equal(status.reason, 'Assigned guide is marked unavailable');
  assert.equal(status.invoice, undefined);
});

test('concurrent competing quotes yield one hold and an accepted quote can be replayed', async t => {
  const { engine, advance } = await setup(t);
  const quotes = await Promise.all([engine.createQuote(selection), engine.createQuote(selection)]);
  const results = await Promise.allSettled(quotes.map(quote => engine.accept(quote.quote_token)));
  const fulfilled = results.flatMap((result, index) => result.status === 'fulfilled' ? [{ result, index }] : []);
  assert.equal(fulfilled.length, 1);
  const [{ result, index }] = fulfilled;
  const replay = await engine.accept(quotes[index].quote_token);
  assert.equal(replay.id, result.value.id);
  assert.equal(replay.booking_token, result.value.booking_token);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(rejected && rejected.reason instanceof BookingError && rejected.reason.status === 409);
  advance(Date.parse(quotes[index].expires_at));
  await assert.rejects(engine.accept(quotes[index].quote_token), { status: 409 });
});

test('a shared vehicle blocks a second eligible driver and guide', async t => {
  const { engine, sheets } = await setup(t);
  const data = sampleCatalogue();
  data.resources.push(
    { ...data.resources[0], id: 'D002', calendar_id: 'second-driver' },
    { ...data.resources[1], id: 'G002', calendar_id: 'second-guide', languages: ['French'] },
  );
  sheets.data = data;
  await engine.refresh(sheets);
  const second = await engine.createQuote({ ...selection, guide_language: 'French' });
  await accept(engine);
  await assert.rejects(engine.accept(second.quote_token), { status: 409 });
});

test('the public catalogue lists unique guide languages from qualified, rostered tour guides', async t => {
  const { engine, sheets } = await setup(t);
  const data = sampleCatalogue();
  const guide = data.resources.find(resource => resource.role === 'guide')!;
  data.resources.push(
    { ...guide, id: 'G002', calendar_id: 'eligible', languages: ['English', 'French'] },
    { ...guide, id: 'G003', calendar_id: 'other-region', region: 'Other', languages: ['Spanish'] },
    { ...guide, id: 'G004', calendar_id: 'inactive', active: false, languages: ['German'] },
    { ...guide, id: 'G005', calendar_id: 'no-skill', skills: [], languages: ['Dutch'] },
    { ...guide, id: 'G006', calendar_id: 'no-roster', roster: [], languages: ['Italian'] },
  );
  sheets.data = data;
  await engine.refresh(sheets);
  const catalogue = engine.listTours();
  assert.deepEqual(catalogue.tours[0].guide_languages, ['English', 'French', 'Indonesian']);
  assert.ok(!JSON.stringify(catalogue).includes('calendar_id'));
});

test('a partial calendar write retries without duplicate events or invoices', async t => {
  const adapter = new FlakyCalendar();
  adapter.failures = 1;
  const { engine, advance } = await setup(t, adapter);
  const booking = await accept(engine);
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).invoice, undefined);
  assert.equal((await adapter.listEngagements('mock-driver', interval)).length, 1);
  advance(now + 1_000);
  await engine.runJobs();
  assert.equal(invoiceFor(engine, booking).id, 1);
  assert.equal((await adapter.listEngagements('mock-driver', interval)).length, 1);
  assert.equal((await adapter.listEngagements('mock-guide', interval)).length, 1);
  await engine.runJobs();
  assert.equal(invoiceFor(engine, booking).id, 1);
});

test('terminal partial failure removes the event and releases the reservation', async t => {
  const adapter = new FlakyCalendar();
  adapter.failures = 3;
  const { engine, advance } = await setup(t, adapter);
  const booking = await accept(engine);
  await engine.runJobs();
  advance(now + 1_000);
  await engine.runJobs();
  advance(now + 3_000);
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'EXCEPTION');
  assert.equal(engine.status(booking.id, booking.booking_token).invoice, undefined);
  assert.equal((await adapter.listEngagements('mock-driver', interval)).length, 0);
  assert.deepEqual((await engine.search(search)).dates[0].departures[0], selection.departure);
});

test('unknown calendar availability fails closed', async t => {
  const adapter = new MockCalendar();
  adapter.listEngagements = async () => { throw new Error('calendar unavailable'); };
  const { engine } = await setup(t, adapter);
  await assert.rejects(engine.search(search), { status: 503 });
  await assert.rejects(engine.createQuote(selection), { status: 503 });
});

test('a conflict prevents invoicing and compensates both provisional events', async t => {
  const { engine, calendar } = await setup(t);
  const booking = await accept(engine);
  await calendar.createProvisional('mock-guide', { id: 'staff-event', ...interval });
  await engine.runJobs();
  const status = engine.status(booking.id, booking.booking_token);
  assert.equal(status.status, 'EXCEPTION');
  assert.equal(status.invoice, undefined);
  assert.equal((await calendar.listEngagements('mock-driver', interval)).length, 0);
  assert.deepEqual((await calendar.listEngagements('mock-guide', interval)).map(event => event.id), ['staff-event']);
});

test('a conflict after payment records the deposit and sends the booking to review', async t => {
  const { engine, calendar, clock } = await setup(t);
  const booking = await accept(engine);
  await engine.runJobs();
  const payment = receipt(invoiceFor(engine, booking), new Date(clock()).toISOString());
  engine.recordPayment(payment);
  await calendar.createProvisional('mock-driver', { id: 'staff-event', ...interval });
  await engine.runJobs();
  const status = engine.status(booking.id, booking.booking_token);
  assert.equal(status.status, 'EXCEPTION');
  assert.equal(status.deposit_status, 'TIMELY');
  assert.equal(status.calendar_status, 'CONFLICT');
  assert.equal(engine.recordPayment(payment).status, 'EXCEPTION');
});

test('when payment at the deadline wins the SQLite update, expiry keeps the assignment', async t => {
  const { engine, advance } = await setup(t);
  const booking = await accept(engine);
  await engine.runJobs();
  const invoice = invoiceFor(engine, booking);
  advance(Date.parse(invoice.deadline));
  engine.recordPayment(receipt(invoice, invoice.deadline));
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'CONFIRMED');
});

test('timely payment after expiry reacquires a new assignment with new event IDs', async t => {
  const { engine, calendar, advance } = await setup(t);
  const booking = await accept(engine);
  await engine.runJobs();
  const [oldEvent] = await calendar.listEngagements('mock-driver', interval);
  const invoice = invoiceFor(engine, booking);
  advance(Date.parse(invoice.deadline) + 1);
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'EXPIRED');
  const payment = receipt(invoice, invoice.deadline);
  engine.recordPayment(payment);
  engine.recordPayment(payment);
  await engine.runJobs();
  const status = engine.status(booking.id, booking.booking_token);
  assert.equal(status.status, 'CONFIRMED');
  assert.equal(status.invoice?.id, invoice.id);
  assert.equal(status.deposit_status, 'TIMELY');
  const [newEvent] = await calendar.listEngagements('mock-driver', interval);
  assert.notEqual(newEvent.id, oldEvent.id);
  assert.equal(newEvent.confirmed, true);
  await calendar.cancel('mock-driver', oldEvent.id);
  assert.deepEqual(await calendar.listEngagements('mock-driver', interval), [newEvent]);
});

test('timely payment cannot displace a subsequent booking and truly late money goes to review', async t => {
  const { engine, advance } = await setup(t);
  const first = await accept(engine);
  await engine.runJobs();
  const firstInvoice = invoiceFor(engine, first);
  advance(Date.parse(firstInvoice.deadline) + 1);
  await engine.runJobs();
  const second = await accept(engine);
  await engine.runJobs();
  const secondInvoice = invoiceFor(engine, second);
  engine.recordPayment(receipt(firstInvoice, firstInvoice.deadline));
  await engine.runJobs();
  assert.equal(engine.status(first.id, first.booking_token).status, 'EXCEPTION');
  assert.equal(engine.status(second.id, second.booking_token).status, 'AWAITING_DEPOSIT');
  advance(Date.parse(secondInvoice.deadline) + 1);
  engine.recordPayment(receipt(secondInvoice, new Date(Date.parse(secondInvoice.deadline) + 1).toISOString(), 'payment-2'));
  await engine.runJobs();
  assert.equal(engine.status(second.id, second.booking_token).status, 'EXCEPTION');
  assert.equal(engine.status(second.id, second.booking_token).deposit_status, 'LATE');
});

test('a pending job and booking bearer scope survive a process restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'travel-booking-'));
  const path = join(dir, 'booking.db');
  const calendarPath = join(dir, 'calendar.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calendar = new MockCalendar(calendarPath);
  const initial = new BookingEngine(calendar, { path, clock: () => now });
  await initial.refresh(new MockSheets());
  const booking = await accept(initial);
  initial.close();
  calendar.close();
  const restoredCalendar = new MockCalendar(calendarPath);
  const restored = new BookingEngine(restoredCalendar, { path, clock: () => now });
  try {
    await restored.runJobs();
    assert.equal(restored.status(booking.id, booking.booking_token).status, 'AWAITING_DEPOSIT');
    assert.equal((await restoredCalendar.listEngagements('mock-guide', interval)).length, 1);
  } finally {
    restored.close();
    restoredCalendar.close();
  }
});

test('public HTTP contract runs from search through confirmed deposit with scoped access', async t => {
  const { engine } = await setup(t);
  const app = createApp(engine, operator);
  t.after(() => app.close());
  const catalogue = await app.inject({ method: 'GET', url: '/api/v1/tours' });
  assert.equal(catalogue.statusCode, 200);
  assert.ok(!catalogue.body.includes('calendar_id'));
  const availability = await app.inject({ method: 'POST', url: '/api/v1/availability/search', payload: search });
  assert.equal(availability.statusCode, 200, availability.body);
  const quote = await app.inject({
    method: 'POST', url: '/api/v1/quotes',
    payload: { ...selection, departure: availability.json().dates[0].departures[0] },
  });
  assert.equal(quote.statusCode, 201, quote.body);
  const bookingURL = '/api/v1/bookings';
  const headers = auth(quote.json().quote_token);
  const invalid = await app.inject({ method: 'POST', url: bookingURL, headers, payload: { accepted: false } });
  assert.equal(invalid.statusCode, 400);
  const customer = { name: 'Sample Guest', email: 'sample@example.test', mobile: '+1 (202) 555-0143' };
  const missingMobile = await app.inject({ method: 'POST', url: bookingURL, headers,
    payload: { accepted: true, customer: { name: customer.name, email: customer.email } } });
  assert.equal(missingMobile.statusCode, 400);
  const invalidMobile = await app.inject({ method: 'POST', url: bookingURL, headers,
    payload: { accepted: true, customer: { ...customer, mobile: '02025550143' } } });
  assert.equal(invalidMobile.statusCode, 400);
  const booking = await app.inject({ method: 'POST', url: bookingURL, headers, payload: { accepted: true, customer } });
  assert.equal(booking.statusCode, 202, booking.body);
  const record = booking.json();
  await engine.runJobs();
  const statusURL = `${bookingURL}/${record.id}`;
  assert.equal((await app.inject({ url: statusURL, headers })).statusCode, 401);
  const status = await app.inject({ url: statusURL, headers: auth(record.booking_token) });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(engine.operations(true)[0].customer_mobile, '+12025550143');
  assert.ok(!status.body.includes('12025550143'));
  const payment = { method: 'POST' as const, url: '/api/v1/mock/payments',
    payload: receipt(status.json().invoice, new Date(now).toISOString()) };
  assert.equal((await app.inject({ ...payment, headers: auth(record.booking_token) })).statusCode, 401);
  assert.equal((await app.inject({ ...payment, headers: auth(operator) })).statusCode, 200);
  await engine.runJobs();
  const confirmed = await app.inject({ url: statusURL, headers: auth(record.booking_token) });
  assert.equal(confirmed.json().status, 'CONFIRMED');
  assert.ok(!confirmed.body.includes('mock-guide'));
});

test('confirmed reschedules keep the original reservation until the replacement is verified', async t => {
  const { engine, calendar } = await setup(t);
  const booking = await accept(engine);
  await engine.runJobs();
  engine.recordPayment(receipt(invoiceFor(engine, booking), new Date(now).toISOString()));
  await engine.runJobs();
  const original = await calendar.listEngagements('mock-driver', interval);
  const next = { start: departure + 6 * 3_600_000, end: departure + 6 * 3_600_000 + 60_000 };
  const nextDeparture = new Date(next.start).toISOString();
  await engine.reschedule(booking.id, nextDeparture, 'ops', 'Guest requested afternoon');
  assert.deepEqual(await calendar.listEngagements('mock-driver', interval), original);
  await calendar.createProvisional('mock-guide', { id: 'staff-event', ...next });
  await engine.runJobs();
  assert.equal(engine.operations()[0].departure, selection.departure);
  assert.equal(engine.operations()[0].status, 'CONFIRMED');
  assert.deepEqual(await calendar.listEngagements('mock-driver', interval), original);
  await calendar.cancel('mock-guide', 'staff-event');
  await engine.reschedule(booking.id, nextDeparture, 'ops', 'Guest requested afternoon');
  await engine.runJobs();
  assert.equal(engine.operations()[0].departure, nextDeparture);
  assert.equal(engine.operations()[0].status, 'CONFIRMED');
  assert.deepEqual(await calendar.listEngagements('mock-driver', interval), []);
  assert.equal((await calendar.listEngagements('mock-driver', next))[0].confirmed, true);
});

test('paid cancellation needs approval and an unpaid cancellation does not approve a later refund', async t => {
  const { engine, calendar } = await setup(t);
  const paid = await accept(engine);
  await engine.runJobs();
  engine.recordPayment(receipt(invoiceFor(engine, paid), new Date(now).toISOString()));
  await engine.runJobs();
  assert.throws(() => engine.cancelBooking(paid.id, 'ops', 'Guest cancelled', false), { status: 409 });
  assert.equal(engine.cancelBooking(paid.id, 'ops', 'Guest cancelled', true).refund_status, 'APPROVED');
  await engine.runJobs();
  assert.deepEqual(await calendar.listEngagements('mock-driver', interval), []);
  assert.equal(engine.recordRefund(paid.id, 'ops', 'bank-refund-1').refund_status, 'RECORDED');
  const unpaid = await accept(engine);
  await engine.runJobs();
  const invoice = invoiceFor(engine, unpaid);
  engine.cancelBooking(unpaid.id, 'ops', 'Guest cancelled', false);
  const late = engine.recordPayment(receipt(invoice, new Date(now).toISOString(), 'after-cancel'));
  assert.equal(late.status, 'CANCELLED');
  assert.equal(late.refund_status, 'REVIEW');
  assert.throws(() => engine.recordRefund(unpaid.id, 'ops', 'bank-refund-2'), { status: 409 });
  assert.equal(engine.approveRefund(unpaid.id, 'ops').refund_status, 'APPROVED');
});

test('post-confirmation external calendar edits surface without releasing inventory', async t => {
  const { engine, calendar } = await setup(t);
  const booking = await accept(engine);
  await engine.runJobs();
  engine.recordPayment(receipt(invoiceFor(engine, booking), new Date(now).toISOString()));
  await engine.runJobs();
  await calendar.createProvisional('mock-driver', { id: 'external', ...interval });
  await engine.reconcileCalendars();
  assert.equal(engine.operations()[0].issue, 'Calendar conflict detected');
  assert.equal(engine.operations()[0].status, 'CONFIRMED');
  await assert.rejects(engine.createQuote(selection), { status: 409 });
  await calendar.cancel('mock-driver', 'external');
  await engine.reconcileCalendars();
  assert.equal(engine.operations()[0].issue, null);
});

test('driver and guide invitations use their reference emails after confirmation and rescheduling', async t => {
  class InvitingCalendar extends MockCalendar {
    recipients = new Map<string, string>();
    failGuideOnce = true;

    async invite(_calendarId: string, id: string, _window: unknown, email: string) {
      if (email === 'guide@example.test' && this.failGuideOnce) {
        this.failGuideOnce = false;
        throw new Error('Temporary Google Calendar failure');
      }
      this.recipients.set(id, email);
    }
  }
  const calendar = new InvitingCalendar();
  const { engine, advance } = await setup(t, calendar);
  const booking = await accept(engine);
  await engine.runJobs();
  assert.equal(calendar.recipients.size, 0);
  assert.equal(engine.operations()[0].calendar_invitation_status, undefined);
  const invoice = invoiceFor(engine, booking);
  engine.recordPayment(receipt(invoice, new Date(now).toISOString()));
  await engine.runJobs();
  assert.equal(engine.operations()[0].status, 'CONFIRMED');
  assert.equal(engine.operations()[0].calendar_invitation_status, 'PENDING');
  assert.deepEqual([...calendar.recipients.values()], ['driver@example.test']);
  advance(now + 60_000);
  await engine.runJobs();
  assert.equal(engine.operations()[0].calendar_invitation_status, 'SENT');
  assert.deepEqual([...calendar.recipients.values()], ['driver@example.test', 'guide@example.test']);
  await engine.reschedule(booking.id, new Date(departure + 6 * 3_600_000).toISOString(), 'ops', 'Later tour');
  assert.equal(calendar.recipients.size, 2);
  await engine.runJobs();
  assert.equal(calendar.recipients.size, 4);
  assert.equal(engine.operations()[0].calendar_invitation_status, 'SENT');
  assert.doesNotMatch(JSON.stringify(engine.listTours()), /@example\.test/);
});

test('departure checks send each reminder and agency readiness notice once', async t => {
  const { engine } = await setup(t);
  const quote = await engine.createQuote(selection);
  const booking = await engine.accept(quote.quote_token, { name: 'Guest', email: 'guest@example.test', mobile: '+12025550143' });
  await engine.runJobs();
  engine.recordPayment(receipt(invoiceFor(engine, booking), new Date(now).toISOString()));
  await engine.runJobs();
  engine.scanDepartures();
  engine.scanDepartures();
  const sent: { recipient: string; subject: string }[] = [];
  const deliver = () => engine.deliverNotifications(async message => { sent.push(message); }, 'https://test.example',
    { name: 'Test Agency', billing: '', instructions: 'Test payment' }, 'ops@example.test');
  await deliver();
  await deliver();
  assert.equal(sent.filter(message => message.subject === 'Your upcoming tour').length, 1);
  assert.equal(sent.filter(message => message.recipient === 'ops@example.test').length, 1);
  assert.equal(engine.operations()[0].readiness[0], 'Pickup details have not been entered.');
});
