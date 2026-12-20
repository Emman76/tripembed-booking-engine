import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { BookingEngine } from '../src/engine.ts';
import { MockCalendar, MockSheets, sampleCatalogue } from '../src/mock.ts';
import { createApp } from '../src/http.ts';
import { siteLanguages } from '../src/appearance.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';
import { deerFlowPlanner } from '../src/travel-planner.ts';

const liveGateway = process.env.TEST_LIVE_DEERFLOW_URL;

const now = Date.parse('2030-01-30T00:00:00Z');
let engineOrigin = '';
const host = createServer((_request, reply) => {
  reply.setHeader('Content-Type', 'text/html');
  reply.end('<!doctype html><html lang="en"><title>Embed test</title>' +
    '<div id="travel-booking"></div><script defer src="' + engineOrigin + '/widget.js" data-container="travel-booking"></script>' +
    '<script defer src="' + engineOrigin + '/concierge.js"></script>');
});
host.listen(0, '127.0.0.1');
await once(host, 'listening');
const address = host.address();
assert.ok(address && typeof address !== 'string');
const demo = 'http://127.0.0.1:' + address.port;
const calendar = new MockCalendar();
const sheets = new MockSheets();
const engine = new BookingEngine(calendar, { clock: () => now });
const catalogue = sampleCatalogue();
const guide = catalogue.resources.find(resource => resource.role === 'guide')!;
const driver = catalogue.resources.find(resource => resource.role === 'driver')!;
guide.languages = ['English'];
catalogue.resources.push({ ...guide, id: 'G002', calendar_id: 'indonesian-guide', languages: ['Indonesian'] });
const bogorTour = { ...catalogue.tours[0], tour_id: 'T003', name: 'Bogor Botanic Garden', name_id: 'Kebun Raya Bogor', region: 'Bogor' };
catalogue.tours.push(bogorTour);
catalogue.prices.push({ ...catalogue.prices[0], tour_id: 'T003', rule_id: 'R003' });
catalogue.vehicles.push({ ...catalogue.vehicles[0], id: 'V002', region: 'Bogor' });
catalogue.resources.push({ ...driver, id: 'D002', vehicle_id: 'V002', calendar_id: 'bogor-driver', region: 'Bogor' },
  { ...guide, id: 'G003', calendar_id: 'bogor-guide', region: 'Bogor' });
sheets.data = catalogue;
await engine.refresh(sheets);
await calendar.createProvisional('indonesian-guide', { id: 'indonesian-guide-unavailable',
  start: Date.parse('2030-01-31T00:00:00Z'), end: Date.parse('2030-01-31T10:00:00Z') });
const operator = 'admin-test-secret';
const settingsDirectory = mkdtempSync(join(tmpdir(), 'travelagent-browser-integrations-'));
const integrations = new IntegrationSettings(settingsDirectory);
let useManagedConcierge = false;
const app = createApp(engine, undefined, false, {
  token: operator, actor: 'test', mode: 'mock', sheets, identity: async () => 'Test identity', integrations,
  plannerConfigured: true,
  calendarAccess: async () => ({ readable: true, writable: true }),
  checkMail: async candidate => {
    assert.equal(candidate.host, candidate.protocol + '.example.test');
    assert.equal(candidate.password, 'synthetic-mail-password');
  },
  checkGoogle: async candidate => {
    assert.equal(candidate.spreadsheetId, 'browser-test-sheet');
    assert.equal(candidate.credentials.client_email, 'booking-test@example.test');
  },
}, { name: 'Sample Agency', billing: 'Sample address', instructions: 'Use mock deposit.' }, undefined, {
  allowedOrigins: [demo], brand: 'Sample Agency',
  conciergeSettings: () => ({ enabled: !useManagedConcierge || integrations.conciergeEnabled(),
    connection: integrations.concierge() }),
  plannerEnabled: () => integrations.plannerEnabled(),
  planner: liveGateway ? deerFlowPlanner(liveGateway, process.env.DEERFLOW_API_TOKEN) : async (_engine, trip) => ({
    researchedAt: new Date(now).toISOString(),
    stops: [
      { place: trip.origin, date: trip.start, items: [
        { kind: 'tour', name: 'Rice Terrace Walk', tour_id: 'T001', guide_language: 'English', availability: 'available' },
      ] },
      { place: trip.destinations[0], date: trip.end, items: [
        { kind: 'transport', mode: 'ferry', name: 'Harbor ferry', details: 'Bali to Lombok', source: 'https://ferry.example.com/' },
        { kind: 'hotel', name: 'Harbor hotel', details: 'Close to the ferry terminal', source: 'https://hotel.example.com/' },
      ] },
    ],
    gaps: ['Check whether the hotel has rooms for your dates.'],
  }),
});
engineOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.BOOKING_BROWSER_CHANNEL || 'chrome',
  args: ['--test-third-party-cookie-phaseout'] });
try {
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  desktop.setDefaultTimeout(10_000);
  const errors: string[] = [];
  desktop.on('pageerror', error => errors.push(error.message));
  await desktop.goto(demo);
  const widget = desktop.frameLocator('iframe[title="Book a tour"]');
  await widget.getByRole('heading', { name: 'Book a private tour' }).waitFor();
  assert.equal(await widget.locator('.booking-landscape').count(), 0);
  try {
    await widget.getByLabel('Tour', { exact: true }).waitFor();
  } catch (error) {
    console.error('Widget output:', await widget.locator('body').innerText(), 'Browser errors:', errors);
    throw error;
  }
  await desktop.getByRole('button', { name: 'Travel concierge', exact: true }).click();
  const concierge = desktop.frameLocator('iframe[title="Travel concierge"]');
  await concierge.getByRole('textbox').fill('I would like a private nature tour');
  await concierge.getByRole('button', { name: 'Send' }).click();
  const recommendation = concierge.locator('section').filter({ hasText: 'Two-Day Nature Tour' });
  await recommendation.getByRole('button', { name: 'Check availability' }).click();
  await widget.locator('select').locator('option:checked').filter({ hasText: 'Two-Day Nature Tour' }).waitFor({ state: 'attached' });
  await desktop.getByRole('button', { name: 'Travel concierge', exact: true }).click();
  const languages = widget.getByRole('combobox', { name: 'Guide language' });
  assert.deepEqual(await languages.locator('option').allTextContents(), ['English', 'Indonesian']);
  await languages.selectOption('Indonesian');
  await widget.getByLabel('Departure month').fill('2030-01');
  await widget.getByRole('button', { name: 'Check availability' }).click();
  await widget.getByRole('button', { name: '2030-01-31 unavailable' }).waitFor();
  assert.deepEqual(await widget.getByLabel('Website language').locator('option').allTextContents(), Object.values(siteLanguages));
  await widget.getByLabel('Website language').selectOption('zh-Hans');
  await widget.getByRole('heading', { name: '预订私人行程' }).waitFor();
  assert.equal(await widget.getByLabel('导游语言').inputValue(), 'Indonesian');
  await widget.getByLabel('网站语言').selectOption('zh-Hant');
  await widget.getByRole('button', { name: '查詢名額' }).waitFor();
  await widget.getByLabel('網站語言').selectOption('id');
  assert.equal(await widget.getByLabel('Bahasa pemandu').inputValue(), 'Indonesian');
  await widget.getByRole('button', { name: '2030-01-31 tidak tersedia' }).waitFor();
  assert.equal(await widget.getByLabel('Tur', { exact: true }).locator('option:checked').textContent(), 'Tur Alam Dua Hari');
  await widget.getByLabel('Bahasa situs').selectOption('en');
  await languages.selectOption('English');
  await widget.getByRole('button', { name: '2030-01-31 available' }).click();
  await widget.getByRole('button', { name: /8:00/ }).click();
  await widget.getByLabel('Full name').fill('Sample Traveller');
  await widget.getByLabel('Email').fill('sample@example.test');
  await widget.getByLabel('Mobile number').fill('+1 (202) 555-0143');
  await widget.getByLabel(/I accept/).check();
  await widget.getByRole('button', { name: 'Reserve this tour' }).click();
  await widget.getByRole('heading', { name: 'Your booking' }).waitFor();
  await engine.runJobs();
  await widget.getByRole('button', { name: 'Download invoice' }).waitFor();
  const [, invoice] = await Promise.all([widget.getByRole('button', { name: 'Download invoice' }).click(), desktop.waitForEvent('download')]);
  assert.match(invoice.suggestedFilename(), /^DEP-\d{6}\.pdf$/);
  assert.deepEqual(errors, []);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mobile.goto(engineOrigin);
  assert.equal(new URL(mobile.url()).pathname, '/book');
  await mobile.getByRole('heading', { name: 'Book a private tour' }).waitFor();
  await mobile.goto(engineOrigin + '/book?tour_id=T002');
  assert.equal(await mobile.getByLabel('Tour', { exact: true }).inputValue(), 'T002');
  const region = mobile.getByLabel('Region', { exact: true });
  const tour = mobile.getByLabel('Tour', { exact: true });
  assert.equal(await region.inputValue(), 'Bali');
  assert.deepEqual(await region.locator('option').allTextContents(), ['All regions', 'Bali', 'Bogor']);
  await mobile.getByLabel('Departure month').fill('2030-02');
  await mobile.getByRole('button', { name: 'Check availability' }).click();
  const availableDates = mobile.getByRole('heading', { name: 'Available dates' });
  await availableDates.waitFor();
  await region.selectOption('Bogor');
  assert.equal(await tour.inputValue(), 'T003');
  assert.deepEqual(await tour.locator('option').allTextContents(), ['Bogor Botanic Garden']);
  assert.equal(await availableDates.isVisible(), false);
  await region.selectOption('');
  assert.equal(await tour.inputValue(), 'T003');
  assert.equal(await tour.locator('option').count(), 3);
  await mobile.goto(engineOrigin + '/book?tour_id=T003');
  await tour.waitFor();
  assert.equal(await region.inputValue(), 'Bogor');
  assert.equal(await tour.inputValue(), 'T003');
  assert.ok(await mobile.locator('body').evaluate(body => body.scrollWidth <= innerWidth));
  await mobile.goto(engineOrigin + '/admin');
  await mobile.getByLabel('Admin access token').fill(operator);
  await mobile.getByRole('button', { name: 'Sign in' }).click();
  await mobile.getByText('Mobile +12025550143', { exact: false }).waitFor();
  const cataloguePreview = await browser.newPage();
  const previewRegion = cataloguePreview.getByLabel('Region', { exact: true });
  const refreshCatalogue = mobile.getByRole('button', { name: 'Refresh catalogue' });
  await mobile.getByRole('link', { name: 'Integrations', exact: true }).click();
  for (const active of [false, true]) {
    bogorTour.active = active;
    await refreshCatalogue.click();
    await mobile.getByText('Catalogue refreshed.', { exact: true }).waitFor();
    await cataloguePreview.goto(engineOrigin + '/book');
    await previewRegion.waitFor();
    assert.deepEqual(await previewRegion.locator('option').allTextContents(),
      active ? ['All regions', 'Bali', 'Bogor'] : ['All regions', 'Bali']);
  }
  await cataloguePreview.close();
  const reference = invoice.suggestedFilename().replace(/\.pdf$/, '');
  await mobile.getByText('Invoice ' + reference, { exact: false }).waitFor();
  const deposit = mobile.locator('#deposit-panel');
  await mobile.getByRole('link', { name: 'Deposits', exact: true }).click();
  await deposit.getByLabel('Invoice number').fill(reference);
  await deposit.getByLabel('Payment reference').fill('browser-bank-receipt');
  const issued = engine.operations()[0].invoice!;
  await deposit.getByLabel('Amount in minor units').fill(String(issued.amount));
  await deposit.getByLabel('Currency').fill(issued.currency);
  await deposit.getByLabel('Verified receipt time (UTC)').fill(new Date(now).toISOString());
  await deposit.getByRole('button', { name: 'Record deposit' }).click();
  await deposit.getByText('Action recorded.', { exact: true }).waitFor();
  assert.equal(engine.operations()[0].deposit_status, 'TIMELY');
  const manage = mobile.getByRole('button', { name: /^Manage / });
  assert.equal(await manage.getAttribute('aria-expanded'), 'false');
  await manage.click();
  assert.equal(await mobile.locator('#operation').evaluate(select => document.activeElement === select), true);
  assert.equal(await manage.getAttribute('aria-expanded'), 'true');
  await mobile.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await mobile.locator('#booking-action').isHidden(), true);
  assert.equal(await manage.evaluate(button => document.activeElement === button), true);
  await mobile.getByRole('button', { name: 'Check calendar access' }).click();
  await mobile.getByText('D001 · driver · Read and write').waitFor();
  await mobile.getByRole('link', { name: 'Settings', exact: true }).click();
  const appearancePanel = mobile.locator('#appearance-panel');
  const invoicePanel = mobile.locator('#invoice-settings-panel');
  const connectionPanel = mobile.locator('#integration-settings-panel');
  for (const panel of [appearancePanel, invoicePanel, connectionPanel]) {
    assert.equal(await panel.getAttribute('open'), null);
  }
  await appearancePanel.locator('summary').press('Enter');
  await mobile.getByLabel('Default website language').selectOption('id');
  await mobile.getByLabel('Body font').selectOption('verdana');
  await mobile.getByLabel('Heading font').selectOption('arial');
  await mobile.getByLabel('Page background').fill('#f5e8d4');
  await mobile.getByLabel('Button colour').fill('#305968');
  await mobile.getByLabel('Heading language').selectOption('en');
  await mobile.getByLabel('Booking heading').fill('Discover the island');
  await mobile.getByLabel('Heading language').selectOption('id');
  await mobile.getByLabel('Booking heading').fill('Jelajahi pulau');
  await mobile.getByLabel('Heading language').selectOption('ko');
  await mobile.getByLabel('Booking heading').fill('섬을 탐험하세요');
  await mobile.getByRole('button', { name: 'Save appearance' }).click();
  await mobile.getByText('Booking site appearance saved.', { exact: true }).waitFor();
  await appearancePanel.locator('summary').click();
  assert.ok(await mobile.getByLabel('Default website language').isHidden());
  await invoicePanel.locator('summary').click();
  const moveUpColumns = await mobile.getByRole('button', { name: /^Move .* up$/ }).evaluateAll(buttons =>
    buttons.map(button => button.getBoundingClientRect().left));
  assert.equal(new Set(moveUpColumns).size, 1);
  await mobile.getByLabel('Invoice currency').selectOption('USD');
  await mobile.getByLabel('Value of 1 IDR in USD').fill('0.01');
  const taxSettings = mobile.getByRole('button', { name: 'Edit Taxes' });
  assert.equal(await taxSettings.getAttribute('aria-expanded'), 'false');
  await taxSettings.click();
  await mobile.getByLabel('Tax already included in tour prices (%)').fill('7.5');
  await mobile.getByLabel('Tax name').fill('VAT');
  await taxSettings.click();
  await mobile.getByRole('button', { name: 'Edit Header' }).click();
  await mobile.getByLabel('Header text').fill('Custom invoice header');
  await mobile.getByRole('button', { name: 'Edit Footer' }).click();
  await mobile.getByLabel('Footer text').fill('Custom invoice footer');
  await mobile.getByRole('button', { name: 'Edit Payment and terms' }).click();
  await mobile.getByLabel('Payment instructions').fill('Include the booking reference with your payment.');
  await mobile.getByLabel('Additional invoice terms').fill('Keep a copy for your records.');
  await mobile.getByRole('checkbox', { name: 'Taxes' }).check();
  await mobile.getByRole('button', { name: 'Move Recipient up' }).click();
  assert.deepEqual(await mobile.locator('#invoice-sections .invoice-section-name').allTextContents(),
    ['Header', 'Recipient', 'Issuer', 'Line items', 'Totals', 'Payment and terms', 'Footer', 'Taxes']);
  const [preview] = await Promise.all([
    mobile.waitForEvent('download'),
    mobile.getByRole('button', { name: 'Download preview' }).click(),
  ]);
  assert.equal(preview.suggestedFilename(), 'invoice-preview.pdf');
  assert.equal(await preview.failure(), null);
  await mobile.getByRole('button', { name: 'Save invoice settings' }).click();
  await mobile.getByText('Invoice settings saved.', { exact: true }).waitFor();
  const persisted = await mobile.evaluate(async token => {
    const response = await fetch('/api/v1/admin/invoice-settings', { headers: { Authorization: 'Bearer ' + token } });
    return (await response.json()).settings;
  }, operator);
  assert.equal(persisted.headerText, 'Custom invoice header');
  assert.equal(persisted.footerText, 'Custom invoice footer');
  assert.equal(persisted.paymentInstructions, 'Include the booking reference with your payment.');
  assert.equal(persisted.additionalTerms, 'Keep a copy for your records.');
  assert.equal(persisted.taxName, 'VAT');
  assert.ok(await mobile.locator('body').evaluate(body => body.scrollWidth <= innerWidth));

  const visitor = await browser.newPage();
  const [landscape] = await Promise.all([
    visitor.waitForResponse(response => /\/assets\/booking-landscape-.*\.webp$/.test(response.url())),
    visitor.goto(engineOrigin + '/book'),
  ]);
  assert.equal(landscape.status(), 200);
  assert.equal(landscape.headers()['content-type'], 'image/webp');
  const heading = visitor.getByRole('heading', { name: 'Jelajahi pulau' });
  await heading.waitFor();
  assert.match(await heading.evaluate(element => getComputedStyle(element).fontFamily), /Arial/);
  assert.match(await visitor.locator('body').evaluate(element => getComputedStyle(element).fontFamily), /Verdana/);
  assert.equal(await visitor.locator('body').evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(245, 232, 212)');
  const submit = visitor.getByRole('button', { name: 'Cek ketersediaan' });
  await submit.waitFor();
  assert.equal(await submit.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(48, 89, 104)');
  await visitor.getByLabel('Bahasa situs').selectOption('ko');
  await visitor.getByRole('heading', { name: '섬을 탐험하세요' }).waitFor();
  await visitor.getByRole('button', { name: '예약 가능 여부 확인' }).waitFor();
  await visitor.getByLabel('사이트 언어').selectOption('ar');
  await visitor.getByRole('heading', { name: 'احجز جولة خاصة' }).waitFor();
  assert.equal(await visitor.locator('html').getAttribute('dir'), 'rtl');
  await visitor.getByLabel('لغة الموقع').selectOption('en');
  await visitor.getByRole('heading', { name: 'Discover the island' }).waitFor();
  await visitor.reload();
  await visitor.getByRole('heading', { name: 'Discover the island' }).waitFor();
  await visitor.getByLabel('Tour', { exact: true }).selectOption('T001');
  await visitor.getByLabel('Guide language').selectOption('English');
  await visitor.getByLabel('Departure month').fill('2030-02');
  await visitor.getByRole('button', { name: 'Check availability' }).click();
  await visitor.getByRole('button', { name: '2030-02-03 available' }).click();
  await visitor.getByRole('button', { name: /8:00/ }).click();
  await visitor.getByText(/^USD\s+90\.00$/).waitFor();
  await visitor.getByText(/^USD\s+22\.50$/).waitFor();

  let rejectedSession: string | undefined;
  await visitor.route('**/api/v1/session', async route => {
    const request = route.request();
    if (request.method() === 'PATCH' && !rejectedSession) {
      rejectedSession = request.headers().authorization;
      await route.fulfill({ status: 404, json: { error: 'Session expired' } });
      return;
    }
    await route.continue();
  });
  await Promise.all([
    visitor.waitForResponse(response => response.url().endsWith('/api/v1/availability/search') && response.ok()),
    visitor.getByRole('button', { name: 'Check availability' }).click(),
  ]);
  await visitor.getByRole('button', { name: '2030-02-03 available' }).waitFor();
  const recovered = await visitor.evaluate(() => sessionStorage.getItem('travel-session'));
  assert.ok(rejectedSession);
  assert.notEqual('Bearer ' + recovered, rejectedSession);

  await visitor.route('**/api/v1/session', async route => {
    const request = route.request();
    if (request.method() === 'PATCH' && request.headers().authorization === 'Bearer ' + recovered) {
      await route.fulfill({ status: 404, json: { error: 'Session expired' } });
      return;
    }
    await route.continue();
  });
  await visitor.getByRole('button', { name: 'Ask the concierge' }).click();
  await visitor.waitForURL('**/concierge');
  await visitor.getByRole('textbox').waitFor();
  const beforeChat = await visitor.evaluate(() => sessionStorage.getItem('travel-session'));
  assert.notEqual(beforeChat, recovered);
  await visitor.route('**/api/v1/session/chat', async route => {
    if (route.request().headers().authorization === 'Bearer ' + beforeChat) {
      await route.fulfill({ status: 404, json: { error: 'Session expired' } });
      return;
    }
    await route.continue();
  });
  await visitor.getByRole('textbox').fill('Which tours are available?');
  await visitor.getByRole('button', { name: 'Send' }).click();
  await visitor.getByText('Choose a tour below to check availability.').waitFor();
  assert.notEqual(await visitor.evaluate(() => sessionStorage.getItem('travel-session')), beforeChat);
  await visitor.unroute('**/api/v1/session/chat');
  await visitor.route('**/api/v1/session/chat', async route => {
    const id = route.request().headers().authorization.slice('Bearer '.length);
    const { preferences } = engine.updateSession(id, { tour_id: 'T001', guest_count: 4, date_requested: '2030-02-03' });
    await route.fulfill({ json: {
      text: '', tours: engine.listTours().tours.filter(tour => tour.tour_id === 'T001'), preferences,
      availability: { date: '2030-02-03', timezone: 'Asia/Makassar', guest_count: 4, status: 'checked',
        results: [{ tour_id: 'T001', guide_language: 'English', departures: ['2030-02-03T00:00:00.000Z'], status: 'available' }] },
    } });
  });
  await visitor.getByRole('textbox').fill('Is Rice Terrace Walk available for four on 2030-02-03?');
  await visitor.getByRole('button', { name: 'Send' }).click();
  await visitor.getByText('Travellers 4', { exact: true }).waitFor();
  await visitor.getByText('08:00', { exact: true }).waitFor();
  const availableTour = visitor.locator('section').filter({ hasText: 'Rice Terrace Walk' });
  await availableTour.getByText('Itinerary', { exact: true }).click();
  await availableTour.getByText('Guided walk | Rice terraces').waitFor();
  await availableTour.getByRole('button', { name: 'Check availability' }).click();
  await visitor.waitForURL('**/book');
  assert.equal(await visitor.getByLabel('Departure month').inputValue(), '2030-02');
  assert.equal(await visitor.getByLabel('Travellers').inputValue(), '4');

  useManagedConcierge = true;
  const settings = connectionPanel;
  await settings.locator('summary').click();
  const enablePlanner = settings.getByLabel('Enable the travel planner on the booking site');
  assert.equal(await enablePlanner.isChecked(), false);
  await enablePlanner.check();
  await settings.getByRole('button', { name: 'Save travel planner settings' }).click();
  await settings.getByText('Travel planner enabled.', { exact: true }).waitFor();
  const plannerPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await plannerPage.goto(engineOrigin + '/book?lang=en');
  await plannerPage.getByRole('link', { name: 'Plan a trip' }).click();
  await plannerPage.getByLabel('Starting point').fill('Bali');
  await plannerPage.getByLabel('Destinations').fill('Lombok');
  await plannerPage.getByLabel('Start date').fill('2030-02-02');
  await plannerPage.getByLabel('End date').fill('2030-02-04');
  await plannerPage.getByLabel('Travelers').fill('3');
  if (liveGateway) {
    await plannerPage.getByLabel('Preferences').fill(
      'Start with the Rice Terrace Walk in Bali, then take a ferry to Lombok. Include a sourced ferry and hotel.');
  }
  const responsePromise = plannerPage.waitForResponse(r => r.url().endsWith('/api/v1/travel-plan'), { timeout: 135000 });
  await plannerPage.getByRole('button', { name: 'Build my itinerary' }).click();
  const planResponse = await responsePromise;
  assert.equal(planResponse.status(), 200, await planResponse.text());
  await plannerPage.getByRole('heading', { name: 'Your itinerary' }).waitFor();
  assert.ok(await plannerPage.locator('body').evaluate(body => body.scrollWidth <= innerWidth));
  if (liveGateway) {
    console.log(await planResponse.text());
    assert.ok(await plannerPage.getByRole('link', { name: /Source ·/ }).count());
  } else {
    assert.equal(await plannerPage.getByRole('link', { name: /ferry.example.com/ }).getAttribute('href'), 'https://ferry.example.com/');
    assert.equal(await plannerPage.getByRole('link', { name: /hotel.example.com/ }).getAttribute('href'), 'https://hotel.example.com/');
  }
  if (process.env.BOOKING_PLANNER_SCREENSHOTS) {
    await plannerPage.screenshot({ path: join(process.env.BOOKING_PLANNER_SCREENSHOTS, 'planner-mobile.png'), fullPage: true });
    await plannerPage.setViewportSize({ width: 1280, height: 900 });
    await plannerPage.screenshot({ path: join(process.env.BOOKING_PLANNER_SCREENSHOTS, 'planner-desktop.png'), fullPage: true });
  }
  await plannerPage.getByRole('link', { name: 'View tour availability' }).click();
  await plannerPage.waitForURL('**/book?*from=planner*');
  await plannerPage.getByLabel('Departure month').waitFor();
  assert.equal(await plannerPage.getByLabel('Departure month').inputValue(), '2030-02');
  assert.equal(await plannerPage.getByRole('spinbutton').inputValue(), '3');
  await enablePlanner.uncheck();
  await settings.getByRole('button', { name: 'Save travel planner settings' }).click();
  await settings.getByText('Travel planner disabled.', { exact: true }).waitFor();
  await plannerPage.goto(engineOrigin + '/plan');
  await plannerPage.waitForURL('**/book');
  await plannerPage.getByRole('spinbutton').waitFor();
  assert.equal(await plannerPage.getByRole('link', { name: 'Plan a trip' }).count(), 0);
  await plannerPage.close();
  await settings.getByLabel('OpenRouter API key').fill('synthetic-openrouter-key');
  await settings.getByLabel('Model ID', { exact: true }).fill('test/model');
  const enableConcierge = settings.getByLabel('Enable the concierge on the booking site');
  await enableConcierge.check();
  await settings.getByRole('button', { name: 'Save concierge settings' }).click();
  await settings.getByText('Concierge enabled.', { exact: true }).waitFor();
  assert.equal(await settings.getByLabel('OpenRouter API key').inputValue(), '');
  await enableConcierge.uncheck();
  await settings.getByRole('button', { name: 'Save concierge settings' }).click();
  await settings.getByText('Concierge disabled.', { exact: true }).waitFor();
  await settings.getByLabel('Spreadsheet ID').fill('browser-test-sheet');
  await settings.getByLabel('Google service-account JSON').setInputFiles({
    name: 'service-account.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ type: 'service_account', client_email: 'booking-test@example.test',
      private_key: '-----BEGIN PRIVATE KEY-----\nSynthetic-test-key\n-----END PRIVATE KEY-----\n' })),
  });
  await settings.getByRole('button', { name: 'Check and save Google connection' }).click();
  await settings.getByText('Google connection saved. Restart the app to apply it.', { exact: true }).waitFor();
  assert.equal(integrations.activeGoogle, undefined);

  const smtp = settings.locator('#smtp-settings');
  await smtp.getByLabel('Send booking emails and deposit invoices').check();
  await smtp.getByLabel('Server hostname').fill('smtp.example.test');
  await smtp.getByLabel('Encryption').selectOption('tls');
  assert.equal(await smtp.getByLabel('Port').inputValue(), '465');
  await smtp.getByLabel('Username').fill('bookings@example.test');
  const password = smtp.getByLabel('Password or app password');
  await password.fill('synthetic-mail-password');
  await smtp.getByLabel('From email address').fill('bookings@example.test');
  await smtp.getByRole('button', { name: 'Check and save SMTP' }).click();
  await smtp.getByText('SMTP connection verified and saved.', { exact: true }).waitFor();
  assert.equal(await password.inputValue(), '');
  assert.equal(integrations.smtp()?.connection.port, 465);

  const imap = settings.locator('#imap-settings');
  await imap.getByLabel('Enable IMAP connection').check();
  await imap.getByLabel('Server hostname').fill('imap.example.test');
  await imap.getByLabel('Username').fill('bookings@example.test');
  await imap.getByLabel('Password or app password').fill('synthetic-mail-password');
  await imap.getByRole('button', { name: 'Check and save IMAP' }).click();
  await imap.getByText('IMAP connection verified and saved.', { exact: true }).waitFor();
  assert.equal(integrations.summary().mail.imap.enabled, true);
  await smtp.getByLabel('Send booking emails and deposit invoices').uncheck();
  await smtp.getByRole('button', { name: 'Save SMTP', exact: true }).click();
  await smtp.getByText('SMTP disabled.', { exact: true }).waitFor();
  assert.equal(integrations.smtp(), undefined);

  await visitor.goto(engineOrigin + '/book');
  await visitor.getByLabel('Tour', { exact: true }).waitFor();
  assert.equal(await visitor.getByRole('button', { name: /ask.*concierge/i }).count(), 0);

  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const adminAddress = reserve.address();
  assert.ok(adminAddress && typeof adminAddress !== 'string');
  reserve.close();
  await once(reserve, 'close');
  const workspaceOrigin = 'http://127.0.0.1:' + adminAddress.port;
  const workspace = createApp(engine, undefined, false, {
    sheets, mode: 'mock', identity: async () => 'Test identity',
    calendarAccess: async () => ({ readable: true, writable: true }),
    oidc: {
      origin: workspaceOrigin, domain: 'example.test', secure: false, staff: new Map([['owner@example.test', 'admin']]),
      provider: {
        async authorizationUrl(callback, _domain, attempt) {
          const url = new URL(callback);
          url.search = new URLSearchParams({ code: 'browser-test', state: attempt.state }).toString();
          return url;
        },
        async authenticate(callback) {
          assert.equal(callback.searchParams.get('code'), 'browser-test');
          return { email: 'owner@example.test', subject: 'workspace-browser-fixture', hostedDomain: 'example.test' };
        },
      },
    },
  });
  await workspace.listen({ host: '127.0.0.1', port: adminAddress.port });
  try {
    const staff = await browser.newPage();
    await staff.goto(workspaceOrigin + '/admin');
    const signIn = staff.getByRole('link', { name: 'Sign in with Google Workspace' });
    await signIn.waitFor();
    assert.ok(await staff.locator('#login').isHidden());
    await signIn.click();
    await staff.locator('#appearance-panel summary').waitFor();
    await staff.reload();
    const signOut = staff.getByRole('button', { name: 'Sign out' });
    await signOut.click();
    await signIn.waitFor();
    assert.ok(await staff.locator('#dashboard').isHidden());
  } finally {
    await workspace.close();
  }
  console.log('Verified booking, invoices, multilingual settings and browser sign-in/sign-out in both admin modes.');
} finally {
  await browser.close();
  for (const filename of ['integration-settings.enc', 'integration-settings.key']) {
    rmSync(join(settingsDirectory, filename), { force: true });
  }
  rmdirSync(settingsDirectory);
  await app.close();
  host.close();
  engine.close();
  calendar.close();
}
