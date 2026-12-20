import { createReadStream, existsSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BookingError } from './contracts.ts';
import { concierge, type ConciergeConfig } from './concierge.ts';
import type { BookingEngine } from './engine.ts';
import { minuteLimiter } from './rate-limit.ts';
import { isSiteLanguage, type SiteLanguage } from './appearance.ts';
import { plannerInput, type PlannerResearch } from './travel-planner.ts';

export type WidgetConfig = {
  allowedOrigins?: string[]; concierge?: ConciergeConfig; brand?: string; stripe?: boolean;
  conciergeSettings?: () => { enabled: boolean; connection?: ConciergeConfig };
  planner?: PlannerResearch;
  plannerEnabled?: () => boolean;
};
const sessionInput = z.object({
  tour_id: z.string().min(1).max(80).optional(),
  departure: z.string().min(20).max(24).optional(),
  date_requested: z.iso.date().optional(),
  guide_language: z.string().min(1).max(80).optional(),
  guest_count: z.number().int().min(1).max(1000).optional(),
}).strict();
const chat = z.object({
  message: z.string().trim().min(1).max(600),
  display_language: z.custom<SiteLanguage>(isSiteLanguage).optional(),
}).strict();

function sessionId(request: FastifyRequest): string {
  const id = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32})$/)?.[1];
  if (!id) throw new BookingError(401, 'Session token required');
  return id;
}

export function registerWidgets(app: FastifyInstance, engine: () => BookingEngine, config: WidgetConfig) {
  const rate = minuteLimiter();
  const output = new URL('../dist/', import.meta.url);
  const origins = (config.allowedOrigins ?? []).map(value => {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== value) throw new Error('Invalid embed origin');
    return url.origin;
  });
  const conciergeSettings = config.conciergeSettings ?? (() => ({ enabled: true, connection: config.concierge }));
  const plannerEnabled = () => Boolean(config.planner && config.plannerEnabled?.());
  let activePlans = 0;
  const assets = new Map([['.js', 'application/javascript'], ['.css', 'text/css'], ['.webp', 'image/webp']]);
  app.get('/', async (_request, reply) => reply.redirect('/book'));
  app.get('/api/v1/widget-config', async () => ({
    allowedOrigins: origins, brand: config.brand, stripe: Boolean(config.stripe), appearance: engine().siteAppearance(),
    conciergeEnabled: conciergeSettings().enabled,
    plannerEnabled: plannerEnabled(),
  }));
  for (const route of ['/book', '/embed/booking', '/embed/concierge', '/concierge', '/plan']) {
    app.get(route, async (_request, reply) => {
      if (route === '/plan' && !plannerEnabled()) return reply.redirect('/book');
      if (route.endsWith('/concierge') && !conciergeSettings().enabled) {
        return reply.redirect(route.startsWith('/embed/') ? '/embed/booking' : '/book');
      }
      const allowed = route.startsWith('/embed/') ? ["'self'", ...origins].join(' ') : "'none'";
      reply.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors " + allowed);
      const file = new URL('index.html', output);
      if (!existsSync(file)) throw new BookingError(503, 'Run npm run build to build the booking interface');
      return reply.type('text/html').send(createReadStream(file));
    });
  }
  app.get<{ Params: { file: string } }>('/assets/:file', async (request, reply) => {
    const name = request.params.file;
    if (!/^[A-Za-z0-9_-]+\.(js|css|webp)$/.test(name)) throw new BookingError(404, 'Asset not found');
    const file = new URL('assets/' + name, output);
    if (!existsSync(file)) throw new BookingError(404, 'Asset not found');
    return reply.type(assets.get(name.slice(name.lastIndexOf('.')))!).send(createReadStream(file));
  });
  for (const route of ['/widget.js', '/concierge.js']) {
    app.get(route, async (_request, reply) => {
      reply.type('application/javascript');
      if (route === '/concierge.js' && !conciergeSettings().enabled) return reply.send('');
      return reply.send(createReadStream(new URL('../public/embed-loader.js', import.meta.url)));
    });
  }
  app.post('/api/v1/sessions', async request => {
    rate('session:' + request.ip, 40);
    return engine().session();
  });
  app.get('/api/v1/session', async request => engine().session(sessionId(request)));
  app.patch('/api/v1/session', async request => {
    const parsed = sessionInput.safeParse(request.body);
    if (!parsed.success) throw new BookingError(400, 'Invalid preferences');
    return engine().updateSession(sessionId(request), parsed.data);
  });
  app.post('/api/v1/session/chat', async request => {
    const settings = conciergeSettings();
    if (!settings.enabled) throw new BookingError(404, 'Concierge is disabled');
    rate('chat:' + request.ip, 12);
    const parsed = chat.safeParse(request.body);
    if (!parsed.success) throw new BookingError(400, 'Send a message of up to 600 characters');
    return concierge(engine(), sessionId(request), parsed.data.message, settings.connection, undefined, parsed.data.display_language);
  });
  app.post('/api/v1/travel-plan', async (request, reply) => {
    if (!plannerEnabled() || !config.planner) throw new BookingError(404, 'Travel planner is disabled');
    const parsed = plannerInput.safeParse(request.body);
    if (!parsed.success) throw new BookingError(400, 'Enter valid trip dates, places and traveler count');
    engine().session(sessionId(request));
    rate('planner:' + request.ip, 3);
    if (activePlans >= 3) throw new BookingError(429, 'The travel planner is busy. Please try again shortly.');
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    reply.raw.once('close', disconnect);
    activePlans++;
    try {
      return await config.planner(engine(), parsed.data, controller.signal);
    } finally {
      activePlans--;
      reply.raw.off('close', disconnect);
    }
  });
}
