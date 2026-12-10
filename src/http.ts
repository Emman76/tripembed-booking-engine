import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import Fastify, { type FastifyError } from 'fastify';
import { BookingError, type Customer, type Receipt, type Selection } from './contracts.ts';
import { BookingEngine } from './engine.ts';
import { registerAdmin, type AdminConfig } from './admin.ts';
import { invoiceNumber, renderInvoice, type InvoiceIssuer } from './invoice.ts';
import { stripeCheckout, stripeReceipt, type StripeConfig } from './stripe.ts';
import { registerWidgets, type WidgetConfig } from './widget-routes.ts';
import { minuteLimiter } from './rate-limit.ts';
import type { BookingEngines } from './booking-runtime.ts';

const fields = {
  tour_id: { type: 'string', minLength: 1, maxLength: 80 },
  guest_count: { type: 'integer', minimum: 1, maximum: 1000 },
  guide_language: { type: 'string', minLength: 1, maxLength: 80 },
} as const;
const routeLimits: Record<string, number> = {
  '/api/v1/availability/search': 80, '/api/v1/quotes': 80,
  '/api/v1/bookings': 100, '/api/v1/bookings/:id/checkout': 30,
  '/api/v1/bookings/:id/invoice': 40, '/api/v1/admin/integrations': 50,
};

function body(properties: Record<string, unknown>) {
  return { type: 'object', properties, additionalProperties: false, required: Object.keys(properties) };
}

function bearer(header?: string): string {
  const token = header?.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1];
  if (!token) throw new BookingError(401, 'Bearer token required');
  return token;
}

export function createApp(source: BookingEngine | BookingEngines, mockOperatorToken?: string, logger = false,
  admin?: AdminConfig, invoiceIssuer?: InvoiceIssuer | (() => InvoiceIssuer), stripe?: StripeConfig, widgets?: WidgetConfig,
  mockInvoiceIssuer?: InvoiceIssuer) {
  const engine = () => source instanceof BookingEngine ? source : source.active();
  const previousMock = () => source instanceof BookingEngine ? undefined : source.previousMock();
  const issuer = () => typeof invoiceIssuer === 'function' ? invoiceIssuer() : invoiceIssuer;
  const bookingEngine = (id: string) => {
    const mock = previousMock();
    return mock?.hasBooking(id) ? mock : engine();
  };
  const rate = minuteLimiter();
  const app = Fastify({
    logger: logger && {
      serializers: { req: (request: { method: string; url?: string }) => ({ method: request.method, url: request.url?.split('?')[0] }) },
    },
    bodyLimit: 8 * 1024,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const path = request.routeOptions.url;
    if (path && routeLimits[path]) rate(path + ':' + request.ip, routeLimits[path]);
  });
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof BookingError) return reply.code(error.status).send({ error: error.message });
    if (error.validation) return reply.code(400).send({ error: 'Invalid request' });
    if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: 'Invalid request' });
    request.log.error(error);
    return reply.code(500).send({ error: 'Internal error' });
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/ready', async (_request, reply) => {
    const ready = !engine().integrationSnapshot().stale;
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'waiting for catalogue' });
  });
  if (admin) registerAdmin(app, engine, admin, issuer, previousMock);
  if (widgets) registerWidgets(app, engine, widgets);
  if (admin || widgets) {
    for (const [file, type] of [
      ['tripembed.css', 'text/css'],
      ['tripembed-archivo.woff2', 'font/woff2'],
      ['tripembed-lora.woff2', 'font/woff2'],
    ]) {
      app.get('/' + file, async (_request, reply) =>
        reply.type(type).send(createReadStream(new URL('../public/' + file, import.meta.url))));
    }
  }
  app.get('/api/v1/tours', async () => engine().listTours());
  type Search = Omit<Selection, 'departure'> & { date_from: string; date_to: string };
  const localDate = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
  app.post<{ Body: Search }>('/api/v1/availability/search', {
    schema: { body: body({ ...fields, date_from: localDate, date_to: localDate }) },
  }, async request => engine().search(request.body));

  const timestamp = { type: 'string', minLength: 20, maxLength: 24 };
  app.post<{ Body: Selection }>('/api/v1/quotes', {
    schema: { body: body({ ...fields, departure: timestamp }) },
  }, async (request, reply) => reply.code(201).send(await engine().createQuote(request.body)));

  app.post<{ Body: { accepted: true; customer: Customer } }>('/api/v1/bookings', {
    schema: { body: {
      type: 'object', required: ['accepted', 'customer'], additionalProperties: false,
      properties: {
        accepted: { type: 'boolean', const: true },
        customer: {
          type: 'object', required: ['name', 'email', 'mobile'], additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' },
            email: { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
            pickup: { type: 'string', maxLength: 300 },
            mobile: { type: 'string', minLength: 1, maxLength: 40 },
          },
        },
      },
    } },
  }, async (request, reply) => {
    const token = bearer(request.headers.authorization);
    const mock = previousMock();
    const booking = mock?.hasQuote(token.split('.', 1)[0])
      ? mock.replayMockQuote(token, request.body.customer)
      : await engine().accept(token, request.body.customer);
    return reply.code(202).send(booking);
  });

  app.get<{ Params: { id: string } }>('/api/v1/bookings/:id', async request =>
    bookingEngine(request.params.id).status(request.params.id, bearer(request.headers.authorization)));

  if (invoiceIssuer) {
    app.get<{ Params: { id: string } }>('/api/v1/bookings/:id/invoice', async (request, reply) => {
      const current = bookingEngine(request.params.id);
      const invoice = current.invoiceDetails(request.params.id, bearer(request.headers.authorization));
      const pdf = await renderInvoice(invoice, (current === previousMock() ? mockInvoiceIssuer : undefined) ?? issuer()!);
      return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="' + invoiceNumber(invoice.id) + '.pdf"')
        .send(Buffer.from(pdf));
    });
  }
  if (stripe) {
    app.post<{ Params: { id: string } }>('/api/v1/bookings/:id/checkout', async request => {
      const current = bookingEngine(request.params.id);
      const invoice = current.invoiceDetails(request.params.id, bearer(request.headers.authorization));
      if (current === previousMock()) throw new BookingError(409, 'This test booking cannot be paid');
      return { url: await stripeCheckout(stripe, invoice) };
    });
    app.register(async routes => {
      routes.removeContentTypeParser('application/json');
      routes.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, payload, done) => done(null, payload));
      routes.post<{ Body: Buffer }>('/api/v1/webhooks/stripe', { bodyLimit: 256 * 1024 }, async request => {
        const header = request.headers['stripe-signature'];
        const receipt = stripeReceipt(request.body, typeof header === 'string' ? header : undefined, stripe.webhookSecret);
        if (receipt) bookingEngine(receipt.booking_id).recordPayment(receipt, receipt.booking_id);
        return { received: true };
      });
    });
  }

  if (mockOperatorToken) {
    app.post<{ Body: Receipt }>('/api/v1/mock/payments', {
      schema: { body: body({
        payment_id: { type: 'string', minLength: 1, maxLength: 128 },
        invoice_id: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        amount: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        received_at: timestamp,
      }) },
    }, async request => {
      const token = Buffer.from(bearer(request.headers.authorization));
      const expected = Buffer.from(mockOperatorToken);
      if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
        throw new BookingError(401, 'Invalid access token');
      }
      if (previousMock()) throw new BookingError(404, 'Mock payments are unavailable');
      return engine().recordPayment(request.body);
    });
  }
  return app;
}
