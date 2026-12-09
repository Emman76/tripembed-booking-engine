import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BookingError, type Receipt } from './contracts.ts';
import type { InvoiceDetails } from './invoice.ts';

const intent = z.object({
  id: z.string().regex(/^pi_[A-Za-z0-9]+$/),
  object: z.literal('payment_intent'),
  status: z.literal('succeeded'),
  currency: z.string().regex(/^[a-z]{3}$/),
  amount_received: z.number().int().positive(),
  metadata: z.object({ booking_id: z.uuid(), invoice_id: z.string().regex(/^\d+$/) }),
});
const event = z.object({ type: z.string(), created: z.number().int().positive(), data: z.object({ object: z.unknown() }) });

export function stripeReceipt(raw: Buffer, header: string | undefined, secret: string, now = Date.now()):
  (Receipt & { booking_id: string }) | undefined {
  const parts = header?.split(',').map(part => part.split('=')) ?? [];
  const timestamp = parts.find(([name]) => name === 't')?.[1] ?? '';
  const signatures = parts.filter(([name, hash]) => name === 'v1' && /^[a-f0-9]{64}$/.test(hash));
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300_000) {
    throw new BookingError(400, 'Invalid payment signature');
  }
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
  if (!signatures.some(([, hash]) => timingSafeEqual(expected, Buffer.from(hash, 'hex')))) {
    throw new BookingError(400, 'Invalid payment signature');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString('utf8')); }
  catch { throw new BookingError(400, 'Invalid payment event'); }
  const envelope = event.safeParse(parsed);
  if (!envelope.success) throw new BookingError(400, 'Invalid payment event');
  if (envelope.data.type !== 'payment_intent.succeeded') return undefined;
  const payment = intent.safeParse(envelope.data.data.object);
  if (!payment.success) throw new BookingError(400, 'Invalid payment intent');
  const object = payment.data;
  const invoice_id = Number(object.metadata.invoice_id);
  if (!Number.isSafeInteger(invoice_id) || invoice_id < 1) throw new BookingError(400, 'Invalid invoice ID');
  return {
    payment_id: 'stripe:' + object.id, invoice_id, amount: object.amount_received,
    currency: object.currency.toUpperCase(), received_at: new Date(envelope.data.created * 1000).toISOString(),
    booking_id: object.metadata.booking_id,
  };
}

export type StripeConfig = { apiKey: string; webhookSecret: string; appBase: string };

export async function stripeCheckout(config: StripeConfig, invoice: InvoiceDetails,
  request: typeof fetch = fetch, now = Date.now()): Promise<string> {
  if (!invoice.payable) throw new BookingError(409, 'This deposit is no longer payable');
  const expiry = Math.floor(Date.parse(invoice.deadline) / 1000);
  if (expiry - Math.floor(now / 1000) < 30 * 60 + 10) {
    throw new BookingError(409, 'The remaining hold is too short for hosted checkout. Contact the agency');
  }
  const returnUrl = new URL('/book', config.appBase).href;
  const data = new URLSearchParams({
    mode: 'payment',
    'adaptive_pricing[enabled]': 'false',
    success_url: returnUrl + '?payment=returned',
    cancel_url: returnUrl + '?payment=cancelled',
    expires_at: String(expiry),
    'payment_method_types[0]': 'card',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': invoice.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(invoice.amount),
    'line_items[0][price_data][product_data][name]': 'Tour deposit · ' + invoice.tour,
    'payment_intent_data[metadata][invoice_id]': String(invoice.id),
    'payment_intent_data[metadata][booking_id]': invoice.booking_id,
  });
  if (invoice.customer?.email) data.set('customer_email', invoice.customer.email);
  const response = await request('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + config.apiKey, 'Idempotency-Key': 'deposit-' + invoice.booking_id },
    body: data, signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response?.ok) throw new BookingError(503, 'Hosted checkout is unavailable');
  const payload = z.object({ url: z.url() }).safeParse(await response.json().catch(() => null));
  if (!payload.success || new URL(payload.data.url).origin !== 'https://checkout.stripe.com') {
    throw new BookingError(503, 'Hosted checkout returned an invalid destination');
  }
  return payload.data.url;
}
