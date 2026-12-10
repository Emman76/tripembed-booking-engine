import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import nodemailer from 'nodemailer';
import { BookingEngine } from '../src/engine.ts';
import { createApp } from '../src/http.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';
import { stripeCheckout, stripeReceipt, type StripeConfig } from '../src/stripe.ts';
import { bookingEmail } from '../src/mail.ts';
import { defaultInvoiceSettings } from '../src/invoice-settings.ts';

const fixtures = { apiKey: 'fake-key', webhookSecret: 'fake-secret', appBase: 'https://booking.example.test' } satisfies StripeConfig;
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });

test('invoice settings apply to future quotes and preserve the issued logo and layout', async t => {
  const clock = Date.parse('2030-01-30T00:00:00Z');
  const calendar = new MockCalendar();
  const sheets = new MockSheets();
  const engine = new BookingEngine(calendar, { clock: () => clock });
  await engine.refresh(sheets);
  const issuer = { name: 'Default Agency', billing: 'Test Address', instructions: 'Use test payment.' };
  const app = createApp(engine, undefined, false, {
    token: 'invoice-admin', identities: [{ actor: 'operator', role: 'operator', token: 'invoice-operator' }],
    mode: 'mock', sheets, identity: async () => 'test', calendarAccess: async () => ({ readable: true, writable: true }),
  }, issuer);
  t.after(async () => { await app.close(); engine.close(); calendar.close(); });

  const url = '/api/v1/admin/invoice-settings';
  const headers = bearer('invoice-admin');
  const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9h8AAAAASUVORK5CYII=';
  const payload = {
    ...defaultInvoiceSettings,
    sourceCurrency: 'IDR', currency: 'USD', exchangeRate: '0.01', taxRateBps: 750,
    logo, issuerName: 'Island Agency', headerText: 'Private departures', footerText: 'Thank you for travelling with us.',
    taxName: 'VAT', paymentInstructions: 'Use the booking reference.', additionalTerms: 'Keep this invoice for your records.',
    layout: ['header', 'recipient', 'issuer', 'items', 'taxes', 'totals', 'payment', 'footer'],
  };
  const save = (body: typeof payload) => app.inject({ method: 'PUT', url, headers, payload: body });
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url, headers: bearer('invoice-operator'), payload })).statusCode, 403);
  assert.equal((await save({ ...payload, exchangeRate: '' })).statusCode, 400);
  assert.equal((await save({ ...payload, sourceCurrency: 'THB' })).statusCode, 409);
  assert.equal((await save({ ...payload, layout: ['header', 'issuer'] })).statusCode, 400);
  const preview = await app.inject({ method: 'POST', url: url + '/preview', headers, payload });
  assert.equal(preview.statusCode, 200, preview.body.slice(0, 150));
  assert.equal((await PDFDocument.load(preview.rawPayload)).getPageCount(), 1);
  assert.equal((await app.inject({ url, headers })).json().settings.currency, null);
  const saved = await save(payload);
  assert.equal(saved.statusCode, 200, saved.body);

  const selection = { tour_id: 'T001', departure: '2030-01-31T00:00:00Z', guest_count: 2, guide_language: 'English' };
  const quote = await engine.createQuote(selection);
  assert.equal(quote.currency, 'IDR');
  assert.deepEqual(quote.invoice_amounts, {
    currency: 'USD', total: 9000, deposit: 2250, taxRateBps: 750, source: { currency: 'IDR', rate: '0.01' },
    items: [{ label: 'Rice Terrace Walk', quantity: 1, amount: 8000 },
      { label: 'Traveller charges', quantity: 2, amount: 1000 }],
  });
  assert.equal((await save({ ...payload, exchangeRate: '0.02', taxRateBps: 200 })).statusCode, 200);
  const booking = await engine.accept(quote.quote_token,
    { name: 'Test Guest', email: 'guest@example.test', mobile: '+12025550143' });
  await engine.runJobs();
  assert.equal((await save({ ...payload, issuerName: 'New Agency', taxName: 'New tax',
    paymentInstructions: 'New instructions', additionalTerms: '' })).statusCode, 200);
  const invoice = engine.invoiceDetails(booking.id, booking.booking_token);
  assert.equal(invoice.currency, 'USD');
  assert.equal(invoice.amount, 2250);
  assert.deepEqual(invoice.invoiceAmounts, quote.invoice_amounts);
  assert.equal(invoice.template?.issuerName, 'Island Agency');
  assert.equal(invoice.template?.taxName, 'VAT');
  assert.equal(invoice.template?.paymentInstructions, payload.paymentInstructions);
  assert.equal(invoice.template?.additionalTerms, payload.additionalTerms);
  assert.deepEqual(invoice.template?.layout, payload.layout);
  const pdf = await app.inject({ url: '/api/v1/bookings/' + booking.id + '/invoice', headers: bearer(booking.booking_token) });
  assert.equal(pdf.statusCode, 200);
  assert.match(pdf.rawPayload.toString('latin1'), /\/Subtype\s*\/Image/);
  const reconcile = (reference: { invoice_id: number } | { invoice_number: string }, currency = 'USD') => app.inject({
    method: 'POST', url: '/api/v1/admin/payments/reconcile', headers,
    payload: { ...reference, payment_id: 'converted', amount: 2250, currency, received_at: new Date(clock).toISOString() },
  });
  const number = engine.status(booking.id, booking.booking_token).invoice!.number;
  assert.equal(number, 'DEP-000001');
  assert.equal((await reconcile({ invoice_number: 'DEP-9007199254740992' })).statusCode, 400);
  assert.equal((await reconcile({ invoice_number: number }, 'IDR')).statusCode, 409);
  const paid = await reconcile({ invoice_number: number });
  assert.equal(paid.statusCode, 200, paid.body);
  assert.equal(paid.json().deposit_status, 'TIMELY');
  const replay = await reconcile({ invoice_id: invoice.id });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().deposit_status, 'TIMELY');
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'CONFIRMED');
});

test('issued invoice email carries the PDF attachment even when payment completes before a retry', async t => {
  let clock = Date.parse('2030-01-30T00:00:00Z');
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar, { clock: () => clock });
  t.after(() => { engine.close(); calendar.close(); });
  await engine.refresh(new MockSheets());
  const quote = await engine.createQuote({
    tour_id: 'T001', departure: '2030-01-31T00:00:00Z', guest_count: 2, guide_language: 'English',
  });
  const booked = await engine.accept(quote.quote_token,
    { name: 'Test Guest', email: 'guest@example.test', mobile: '+12025550143' });
  const issuer = { name: 'Test Agency', billing: 'Test Address', instructions: 'Use test payment.' };
  const base = 'https://booking.example.test';
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const delivered: string[] = [];
  await engine.deliverNotifications(async () => assert.fail('No invoice exists before calendar holds'), base, issuer);
  await engine.runJobs();

  let attempted = 0;
  await engine.deliverNotifications(async message => {
    attempted++;
    assert.equal(message.attachment?.filename, 'DEP-000001.pdf');
    throw new Error('Temporary SMTP failure');
  }, base, issuer);
  assert.equal(attempted, 1);

  const invoice = engine.invoiceDetails(booked.id, booked.booking_token);
  engine.recordPayment({ payment_id: 'early-test-payment', invoice_id: invoice.id, amount: invoice.amount,
    currency: invoice.currency, received_at: new Date(clock).toISOString() });
  await engine.runJobs();
  clock += 60_000;
  const send = async (message: Parameters<typeof bookingEmail>[0]) => {
    if (message.attachment) {
      assert.equal((await PDFDocument.load(message.attachment.content)).getTitle(), 'Deposit invoice DEP-000001');
    }
    const result = await transport.sendMail(bookingEmail(message, 'agency@example.test', base));
    delivered.push(result.message.toString());
  };
  await engine.deliverNotifications(send, base, issuer);
  await engine.deliverNotifications(send, base, issuer);
  const withAttachment = delivered.filter(message => /application\/pdf/i.test(message));
  assert.equal(delivered.length, 2);
  assert.equal(withAttachment.length, 1);
  assert.match(withAttachment[0], /To: guest@example\.test/);
  assert.match(withAttachment[0], /filename=DEP-000001\.pdf/);
  assert.doesNotMatch(withAttachment[0], /12025550143/);
});

test('scoped invoice PDF and signed Stripe webhook confirm the same booking once', async t => {
  const clock = Date.now();
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar, { clock: () => clock });
  await engine.refresh(new MockSheets());
  const date = new Date(clock + 3 * 86400_000).toISOString().slice(0, 10);
  const query = { tour_id: 'T001', guest_count: 2, guide_language: 'English' };
  const available = await engine.search({ ...query, date_from: date, date_to: date });
  const quote = await engine.createQuote({ ...query, departure: available.dates[0].departures[0] });
  const booking = await engine.accept(quote.quote_token,
    { name: 'Casey Guest', email: 'casey@example.test', mobile: '+12025550143' });
  await engine.runJobs();
  const app = createApp(engine, undefined, false, undefined, {
    name: 'Test Agency', billing: 'Test Address', instructions: 'Pay in hosted checkout.',
  }, fixtures);
  t.after(async () => { await app.close(); engine.close(); calendar.close(); });
  const invoicePath = '/api/v1/bookings/' + booking.id + '/invoice';
  assert.equal((await app.inject({ url: invoicePath, headers: bearer(quote.quote_token) })).statusCode, 401);
  const pdf = await app.inject({ url: invoicePath, headers: bearer(booking.booking_token) });
  assert.equal(pdf.statusCode, 200, pdf.body.slice(0, 80));
  assert.match(String(pdf.headers['content-disposition']), /DEP-000001\.pdf/);
  assert.equal((await PDFDocument.load(pdf.rawPayload)).getTitle(), 'Deposit invoice DEP-000001');

  const invoice = engine.invoiceDetails(booking.id, booking.booking_token);
  const seconds = Math.floor(clock / 1000);
  const payload = JSON.stringify({ type: 'payment_intent.succeeded', created: seconds, data: { object: {
    id: 'pi_casey', object: 'payment_intent', status: 'succeeded', currency: invoice.currency.toLowerCase(),
    amount_received: invoice.amount, metadata: { booking_id: booking.id, invoice_id: String(invoice.id) },
  } } });
  const hash = createHmac('sha256', fixtures.webhookSecret).update(seconds + '.' + payload).digest('hex');
  const signature = 't=' + seconds + ',v1=' + hash;
  assert.throws(() => stripeReceipt(Buffer.from(payload), signature, fixtures.webhookSecret, clock + 400_000), { status: 400 });
  const webRequest = { method: 'POST' as const, url: '/api/v1/webhooks/stripe', payload };
  const content = { 'content-type': 'application/json' };
  assert.equal((await app.inject({ ...webRequest, headers: content })).statusCode, 400);
  assert.equal((await app.inject({ ...webRequest, payload: payload + ' ', headers: { ...content, 'stripe-signature': signature } })).statusCode, 400);
  for (let retry = 0; retry < 2; retry++) {
    const response = await app.inject({ ...webRequest, headers: { ...content, 'stripe-signature': signature } });
    assert.equal(response.statusCode, 200, response.body);
  }
  await engine.runJobs();
  assert.equal(engine.status(booking.id, booking.booking_token).status, 'CONFIRMED');
});

test('hosted Checkout derives amount, reference and expiry server-side', async () => {
  const now = Date.now();
  const invoice = {
    id: 7, booking_id: 'booking-7', payable: true,
    amount: 2300, currency: 'USD', tour: 'Example', deadline: new Date(now + 60 * 60_000).toISOString(),
    total: 6900, terms: 'Test', departure: new Date().toISOString(), timezone: 'UTC', customer: undefined,
  };
  const adapter: typeof fetch = async (_url, options) => {
    const body = options?.body as URLSearchParams;
    assert.equal(body.get('line_items[0][price_data][unit_amount]'), '2300');
    assert.equal(body.get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(body.get('adaptive_pricing[enabled]'), 'false');
    assert.equal(body.get('payment_intent_data[metadata][invoice_id]'), '7');
    assert.equal(body.get('expires_at'), String(Math.floor(Date.parse(invoice.deadline) / 1000)));
    assert.equal(new Headers(options?.headers).get('Idempotency-Key'), 'deposit-booking-7');
    return Response.json({ url: 'https://checkout.stripe.com/c/pay/example' });
  };
  assert.equal(await stripeCheckout(fixtures, invoice, adapter, now), 'https://checkout.stripe.com/c/pay/example');
  await assert.rejects(stripeCheckout(fixtures, { ...invoice, payable: false }, adapter, now), { status: 409 });
});
