import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { buttonText, isSiteLanguage, siteFonts, siteLanguages, type LocalizedText, type SiteAppearance, type SiteLanguage } from '../src/appearance.ts';
import { errorMessage, localeTags, messages } from './messages.ts';
import type { BookingPreferences as Preferences, ItineraryItem } from '../src/contracts.ts';
import type { ConciergeAvailability } from '../src/concierge.ts';
import type { TravelPlan } from '../src/travel-planner.ts';
import { TravelPlanner, type TripRequest } from './travel-planner.tsx';
import './style.css';

type Tour = { tour_id: string; name: string; description?: string; name_id?: string; description_id?: string;
  nameTranslations?: LocalizedText; descriptionTranslations?: LocalizedText;
  duration_minutes: number; min_guests: number; max_guests: number; region?: string;
  guide_languages: string[]; itinerary?: Pick<ItineraryItem, 'day' | 'activity' | 'location'>[] };
type DateOption = { date: string; departures: string[] };
type Quote = { quote_token: string; expires_at: string; return_at: string; currency: string; amount: number; deposit: number;
  terms: string; terms_id?: string; termsTranslations?: LocalizedText;
  invoice_amounts?: { currency: string; total: number; deposit: number } };
type BookingStatus = 'HOLD_PENDING_SYNC' | 'AWAITING_DEPOSIT' | 'CONFIRMED' | 'EXCEPTION' | 'EXPIRED' | 'CANCELLED' | 'IN_PROGRESS' | 'COMPLETED';
type Booking = { id: string; booking_token?: string; status: BookingStatus; reason?: string; invoice?: { deadline: string } };
type Config = { brand?: string; allowedOrigins: string[]; stripe: boolean; conciergeEnabled?: boolean;
  plannerEnabled?: boolean; appearance?: SiteAppearance | null };
const chatMode = location.pathname.endsWith('/concierge');
const embedded = location.pathname.startsWith('/embed/');
const params = new URLSearchParams(location.search);
const emailed = new URLSearchParams(location.hash.slice(1));
const emailedId = emailed.get('booking_id');
const emailedToken = emailed.get('token');
if (emailedId && emailedToken) history.replaceState(null, '', location.pathname + location.search);
const namespace = 'travel-booking';
document.documentElement.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';

function cached(key: string, value?: string): string {
  try {
    if (value !== undefined) {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    }
    return sessionStorage.getItem(key) ?? '';
  } catch { return ''; }
}

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, method = 'GET', data?: unknown, token?: string): Promise<T> {
  const response = await fetch('/api/v1/' + path, {
    method, headers: {
      ...(data !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: data !== undefined ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) throw new RequestError(response.status, (await response.json()).error ?? 'Request failed');
  return response.json();
}

async function researchTrip(trip: TripRequest) {
  let id = cached('travel-session');
  if (id) {
    try {
      return await request<TravelPlan>('travel-plan', 'POST', trip, id);
    } catch (error) {
      if (!(error instanceof RequestError) || error.status !== 404 || error.message !== 'Session expired') throw error;
    }
  }
  id = (await request<{ id: string }>('sessions', 'POST')).id;
  cached('travel-session', id);
  return request<TravelPlan>('travel-plan', 'POST', trip, id);
}

function money(amount: number, currency: string, locale: string) {
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'code' });
  return format.format(amount / 10 ** format.resolvedOptions().maximumFractionDigits!);
}

function localTime(value: string, zone: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(new Date(value));
}

function siteLanguage(value: string | null): SiteLanguage | undefined {
  return isSiteLanguage(value) ? value : undefined;
}

function applyAppearance(appearance: SiteAppearance) {
  const { colours, bodyFont, headingFont } = appearance;
  const css = document.documentElement.style;
  for (const [name, value] of Object.entries({
    '--bg': colours.background, '--card': colours.surface, '--ink': colours.text, '--button': colours.accent,
    '--text': buttonText(colours.accent), '--body-font': siteFonts[bodyFont].stack, '--heading-font': siteFonts[headingFont].stack,
    '--line': 'color-mix(in srgb, ' + colours.text + ' 45%, ' + colours.surface + ')',
  })) css.setProperty(name, value);
}

function monthRange(month: string) {
  const [year, number] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  return { date_from: month + '-01', date_to: last };
}

function guideLanguageFor(tour: Tour | undefined, preferred?: string): string {
  const options = tour?.guide_languages ?? [];
  return preferred && options.includes(preferred) ? preferred : options[0] ?? '';
}

function App() {
  const [config, setConfig] = useState<Config>({ allowedOrigins: [], stripe: false });
  const [language, setLanguage] = useState<SiteLanguage | undefined>(() =>
    siteLanguage(params.get('lang')) ?? siteLanguage(cached('travel-site-language')));
  const [parentOrigin, setParentOrigin] = useState('');
  const [hasBridge, setHasBridge] = useState(false);
  const [session, setSession] = useState(() => cached('travel-session'));
  const sessionState = useRef<{ id: string; renewal?: Promise<string> }>({ id: session });
  const [prefs, setPrefs] = useState<Preferences>({ guest_count: 2 });
  const [tours, setTours] = useState<Tour[]>([]);
  const [region, setRegion] = useState('');
  const [zone, setZone] = useState('UTC');
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [days, setDays] = useState<DateOption[] | null>(null);
  const [selectedDay, setSelectedDay] = useState('');
  const [quote, setQuote] = useState<Quote>();
  const [booking, setBooking] = useState<Booking>();
  const [token, setToken] = useState(() => emailedToken ?? cached('travel-booking-token'));
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState('');
  const [recommendations, setRecommendations] = useState<Tour[]>([]);
  const [chatAvailability, setChatAvailability] = useState<ConciergeAvailability>();
  const resultToFocus = useRef<'dates' | 'quote' | 'booking' | null>(null);
  const datesHeading = useRef<HTMLHeadingElement>(null);
  const quoteHeading = useRef<HTMLHeadingElement>(null);
  const bookingHeading = useRef<HTMLHeadingElement>(null);
  const errorNotice = useRef<HTMLParagraphElement>(null);
  const displayLanguage = language ?? config.appearance?.defaultLanguage ?? 'en';
  const t = messages[displayLanguage];
  const locale = localeTags[displayLanguage];
  const hostedBooking = !chatMode && !embedded;
  const calendarStart = days?.[0] ? new Date(days[0].date) : undefined;
  const calendarLocale = new Intl.Locale(locale) as Intl.Locale & {
    getWeekInfo?(): { firstDay: number };
    weekInfo?: { firstDay: number };
  };
  const firstWeekday = (calendarLocale.getWeekInfo?.()?.firstDay ?? calendarLocale.weekInfo?.firstDay ?? 0) % 7;
  const calendarOffset = calendarStart ? (calendarStart.getUTCDay() - firstWeekday + 7) % 7 : 0;
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const dayNumber = new Intl.NumberFormat(locale);
  const bookingHeadingOverride = config.appearance?.headings[displayLanguage];
  const title = chatMode ? t.concierge : bookingHeadingOverride || t.book;
  const tourName = (tour: Tour) =>
    tour.nameTranslations?.[displayLanguage] ?? (displayLanguage === 'id' ? tour.name_id : undefined) ?? tour.name;
  const tourDescription = (tour: Tour) =>
    tour.descriptionTranslations?.[displayLanguage] ?? (displayLanguage === 'id' ? tour.description_id : undefined) ?? tour.description;

  useEffect(() => {
    document.documentElement.lang = displayLanguage;
    document.documentElement.dir = displayLanguage === 'ar' ? 'rtl' : 'ltr';
    document.title = title;
  }, [displayLanguage, title]);
  useEffect(() => {
    if (config.appearance) applyAppearance(config.appearance);
  }, [config.appearance]);
  useEffect(() => {
    if (embedded || busy || !resultToFocus.current) return;
    const headings = { dates: datesHeading, quote: quoteHeading, booking: bookingHeading };
    headings[resultToFocus.current].current?.focus();
    resultToFocus.current = null;
  }, [busy, days, quote, booking]);
  useEffect(() => {
    if (hostedBooking && ready && error) errorNotice.current?.focus();
  }, [error, hostedBooking, ready]);

  function post(type: string, detail: object = {}) {
    if (parentOrigin) parent.postMessage({ namespace, type, ...detail }, parentOrigin);
  }

  function rememberSession(id: string) {
    sessionState.current.id = id;
    cached('travel-session', id);
    setSession(id);
  }

  async function withSession<T>(action: (id: string) => Promise<T>, restored?: Preferences): Promise<T> {
    const state = sessionState.current;
    const previous = state.id;
    try {
      return await action(previous);
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 404 || failure.message !== 'Session expired') throw failure;
    }
    if (state.id === previous) {
      state.renewal ??= request<{ id: string }>('sessions', 'POST').then(async ({ id }) => {
        if (restored) await request('session', 'PATCH', restored, id);
        if (state.id === previous) {
          rememberSession(id);
          post('session', { id, replaces: previous });
        }
        return state.id;
      }).finally(() => { state.renewal = undefined; });
      const renewed = await state.renewal;
      return action(renewed);
    }
    return action(state.id);
  }

  async function reload(id: string, catalogue = tours) {
    const saved = await request<{ preferences: Preferences }>('session', 'GET', undefined, id);
    const restored = catalogue.find(tour => tour.tour_id === (params.get('tour_id') || saved.preferences.tour_id));
    if (restored) setRegion(current => current ? restored.region ?? '' : current);
    setPrefs(current => ({ ...current, ...saved.preferences, ...(params.get('tour_id') && { tour_id: params.get('tour_id')! }) }));
    if (saved.preferences.date_requested) setMonth(saved.preferences.date_requested.slice(0, 7));
    setDays(null);
    setQuote(undefined);
  }

  useEffect(() => {
    void (async () => {
      try {
        const [settings, catalogue] = await Promise.all([
          request<Config>('widget-config'), request<{ tours: Tour[]; timezone: string }>('tours'),
        ]);
        setConfig(settings);
        setTours(catalogue.tours);
        setZone(catalogue.timezone);
        const preselected = catalogue.tours.find(tour => tour.tour_id === params.get('tour_id'));
        if (preselected?.region) setRegion(preselected.region);
        setPrefs(current => ({ ...current, tour_id: preselected?.tour_id ?? catalogue.tours[0]?.tour_id }));
        if (embedded && parent !== window && document.referrer) {
          const origin = new URL(document.referrer).origin;
          if (origin === location.origin || settings.allowedOrigins.includes(origin)) setParentOrigin(origin);
        }
        let id = session;
        if (id) {
          try { await reload(id, catalogue.tours); } catch { id = ''; }
        }
        if (!id) {
          id = (await request<{ id: string }>('sessions', 'POST')).id;
          rememberSession(id);
        }
        const date = params.get('date') ?? '';
        const plannerDate = Date.parse(date);
        const guests = Number(params.get('guests'));
        const fromPlanner = params.get('from') === 'planner' && preselected &&
          Number.isFinite(plannerDate) && new Date(plannerDate).toISOString().slice(0, 10) === date && Number.isInteger(guests) &&
          guests >= preselected.min_guests && guests <= preselected.max_guests;
        if (fromPlanner && preselected) {
          const guide_language = guideLanguageFor(preselected, params.get('guide_language') ?? undefined);
          setPrefs({ tour_id: preselected.tour_id, date_requested: date, guest_count: guests, guide_language });
          setMonth(date.slice(0, 7));
        }
        const existing = emailedId ?? (fromPlanner ? '' : cached('travel-booking-id'));
        if (!chatMode && existing && token) {
          try {
            setBooking(await request<Booking>('bookings/' + encodeURIComponent(existing), 'GET', undefined, token));
            cached('travel-booking-id', existing);
            cached('travel-booking-token', token);
          }
          catch { cached('travel-booking-id', ''); cached('travel-booking-token', ''); setToken(''); }
        }
        setReady(true);
      } catch (failure) { setError((failure as Error).message); }
    })();
  }, []);

  useEffect(() => {
    if (!parentOrigin) return;
    const observer = new ResizeObserver(() => post('resize', { height: document.getElementById('root')?.offsetHeight ?? 600 }));
    observer.observe(document.getElementById('root')!);
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.origin !== parentOrigin || event.data?.namespace !== namespace) return;
      if (event.data.type === 'session') setHasBridge(true);
      if (event.data.type === 'session' && /^[A-Za-z0-9_-]{32}$/.test(event.data.id) && event.data.id !== session) {
        const id = event.data.id as string;
        void reload(id).then(() => rememberSession(id)).catch(() => post('session', { id: session }));
      }
      if (event.data.type === 'refresh' && session) void reload(session).catch(() => undefined);
    }
    window.addEventListener('message', receive);
    if (session) post('session', { id: session });
    return () => { observer.disconnect(); window.removeEventListener('message', receive); };
  }, [parentOrigin, session]);

  useEffect(() => {
    if (!booking?.id || !token || ['CONFIRMED', 'EXCEPTION', 'EXPIRED', 'CANCELLED'].includes(booking.status)) return;
    const timer = window.setInterval(() => {
      void request<Booking>('bookings/' + booking.id, 'GET', undefined, token).then(setBooking).catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [booking?.id, booking?.status, token]);

  const regions = [...new Set(tours.flatMap(tour => tour.region ? [tour.region] : []))]
    .sort((left, right) => left.localeCompare(right, locale));
  const visibleTours = region ? tours.filter(tour => tour.region === region) : tours;
  const selected = visibleTours.find(tour => tour.tour_id === prefs.tour_id) ?? visibleTours[0];
  const guideLanguage = guideLanguageFor(selected, prefs.guide_language);
  const durationMinutes = selected?.duration_minutes ?? 0;
  const duration = durationMinutes > 0
    ? new Intl.NumberFormat(locale, {
      style: 'unit', unit: durationMinutes % 60 === 0 ? 'hour' : 'minute', unitDisplay: 'long',
    }).format(durationMinutes % 60 === 0 ? durationMinutes / 60 : durationMinutes)
    : '';
  function change(change: Preferences) {
    setPrefs(current => ({ ...current, ...change, departure: undefined }));
    setDays(null);
    setQuote(undefined);
  }
  function changeRegion(next: string) {
    setRegion(next);
    if (next && selected?.region !== next) change({ tour_id: tours.find(tour => tour.region === next)?.tour_id });
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  async function save(preferences: Preferences) {
    await withSession(id => request('session', 'PATCH', preferences, id));
  }
  async function search(event: FormEvent) {
    event.preventDefault();
    await searchAvailability(guideLanguage, true);
  }
  async function switchGuideLanguage(language: string) {
    change({ guide_language: language });
    if (days !== null) await searchAvailability(language);
  }
  async function searchAvailability(language: string, focusResults = false) {
    setSearching(true);
    await run(async () => {
      const selection = { tour_id: selected?.tour_id, guest_count: prefs.guest_count, guide_language: language };
      await save(selection);
      const result = await request<{ dates: DateOption[] }>('availability/search', 'POST', { ...selection, ...monthRange(month) });
      if (focusResults) resultToFocus.current = 'dates';
      setDays(result.dates);
      const preferred = params.get('from') === 'planner'
        ? result.dates.find(day => day.date === prefs.date_requested && day.departures.length) : undefined;
      setSelectedDay(preferred?.date ?? '');
      setQuote(undefined);
    });
    setSearching(false);
  }
  async function getQuote(departure: string) {
    await run(async () => {
      setPrefs(current => ({ ...current, departure }));
      const result = await request<Quote>('quotes', 'POST', {
        tour_id: selected?.tour_id, guest_count: prefs.guest_count, guide_language: guideLanguage, departure,
      });
      resultToFocus.current = 'quote';
      setQuote(result);
    });
  }
  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await run(async () => {
      const customer = { name: String(form.get('name')), email: String(form.get('email')),
        mobile: String(form.get('mobile')), pickup: String(form.get('pickup') || '') };
      const accepted = await request<Booking>('bookings', 'POST', { accepted: true, customer }, quote!.quote_token);
      resultToFocus.current = 'booking';
      cached('travel-booking-id', accepted.id);
      cached('travel-booking-token', accepted.booking_token!);
      setToken(accepted.booking_token!);
      setBooking(accepted);
    });
  }
  async function download() {
    await run(async () => {
      const response = await fetch('/api/v1/bookings/' + booking!.id + '/invoice', { headers: { Authorization: 'Bearer ' + token } });
      if (!response.ok) throw new Error(messages.en.invoiceError);
      const address = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = address;
      link.download = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'deposit-invoice.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(address), 5000);
    });
  }
  async function openOther(tour?: Tour, availableLanguage?: string) {
    await run(async () => {
      const next = tour ?? selected;
      const language = guideLanguageFor(next, availableLanguage ?? prefs.guide_language);
      await save({ ...prefs, tour_id: next?.tour_id, guide_language: language || undefined });
      if (hasBridge) post('open');
      else location.assign(chatMode ? (embedded ? '/embed/booking' : '/book') : (embedded ? '/embed/concierge' : '/concierge'));
    });
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      const result = await withSession(id => request<{
        text: string; tours: Tour[]; preferences: Preferences; availability?: ConciergeAvailability;
      }>(
        'session/chat', 'POST', { message, display_language: displayLanguage }, id), prefs);
      setReply(result.text);
      setRecommendations(result.tours);
      setChatAvailability(result.availability);
      setPrefs(current => ({ ...current, ...result.preferences }));
      setMessage('');
    });
  }

  return <main className={hostedBooking ? 'hosted-booking' : undefined}>
    {hostedBooking && <link rel="stylesheet" href="/tripembed.css" precedence="default" />}
    <header className="site-header">
      {hostedBooking && <p className="tripembed-brand">
        <span className="tripembed-mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M7 7h10v10M7 17 17 7" /></svg>
        </span>
        tripembed.
      </p>}
      {config.brand && <p className="brand">{config.brand}</p>}
      {hostedBooking && config.plannerEnabled && <a className="planner-entry"
        href={'/plan?' + new URLSearchParams({ lang: displayLanguage,
          ...(params.get('theme') === 'dark' && { theme: 'dark' }) })} lang="en">Plan a trip</a>}
      <div className="site-language">
        <label htmlFor="site-language">{t.language}</label>
        <select id="site-language" value={displayLanguage} onChange={event => {
          const next = siteLanguage(event.target.value);
          if (!next) return;
          cached('travel-site-language', next);
          if (params.has('lang')) {
            const url = new URL(location.href);
            url.searchParams.set('lang', next);
            history.replaceState(null, '', url);
          }
          setLanguage(next);
        }}>
          {Object.entries(siteLanguages).map(([key, value]) => <option key={key} value={key} lang={key}>{value}</option>)}
        </select>
      </div>
    </header>
    {hostedBooking && <div className="booking-landscape" aria-hidden="true" />}
    <div className={hostedBooking ? 'booking-content' : undefined}>
    <h1 className={hostedBooking && !bookingHeadingOverride ? 'default-heading' : undefined}>{title}</h1>
    {error && <p className="error" ref={errorNotice} tabIndex={hostedBooking ? -1 : undefined} role="alert">{errorMessage(displayLanguage, error)}</p>}
    {!ready && !error && <p role="status">{t.loading}</p>}
    {ready && chatMode && <>
      <form onSubmit={send}>
        <label>{t.chatPrompt}
          <textarea value={message} onChange={event => setMessage(event.target.value)} required maxLength={600} rows={3} />
        </label>
        <p>{t.chatPrivacy}</p>
        <button disabled={busy}>{t.send}</button>
      </form>
      {reply && <p className="card" aria-live="polite">{reply === messages.en.chatOffline ? t.chatOffline : reply}</p>}
      {chatAvailability && <section className="card" aria-live="polite">
        <h2>{t.departuresOn} {new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' })
          .format(new Date(chatAvailability.date))}</h2>
        {chatAvailability.status === 'past' && <p>{t.pastDate}</p>}
        {chatAvailability.status === 'needsParty' && <p>{t.partyNeeded}</p>}
        {chatAvailability.status === 'checked' && <>
          <p>{t.travellers} {chatAvailability.guest_count}</p>
          {!chatAvailability.results.length && <p>{t.noDates}</p>}
        </>}
      </section>}
      {recommendations.map(tour => {
        const result = chatAvailability?.results.find(item => item.tour_id === tour.tour_id);
        return <section key={tour.tour_id} className="card">
          <h2>{tourName(tour)}</h2>{tourDescription(tour) && <p>{tourDescription(tour)}</p>}
          {result?.status === 'unavailable' && <p>{t.unavailable}</p>}
          {result?.status === 'unverified' && <p>{t.availabilityUnknown}</p>}
          {result?.status === 'available' && chatAvailability && <>
            <p>{t.guideLanguage} {result.guide_language}</p>
            <ul>{result.departures.map(departure => <li key={departure}>
              {new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone: chatAvailability.timezone }).format(new Date(departure))}
            </li>)}</ul>
            <p>{chatAvailability.timezone}</p>
          </>}
          {!!tour.itinerary?.length && <details>
            <summary>{t.itinerary}</summary>
            <ol>{tour.itinerary.map((item, index) => <li key={index}>
              {item.activity} | {item.location}
            </li>)}</ol>
          </details>}
          <button disabled={busy} onClick={() => void openOther(tour, result?.guide_language)}>{t.availability}</button>
        </section>;
      })}
      <button className="quiet" onClick={() => void openOther()}>{t.openBooking}</button>
    </>}
    {ready && !chatMode && !booking && <>
      <form className="card stack booking-search" onSubmit={search} aria-busy={searching}>
        <div className={regions.length ? 'booking-location' : undefined}>
          {regions.length > 0 && <div className="field">
            <label htmlFor="booking-region">{t.region}</label>
            <select id="booking-region" value={region} disabled={busy} onChange={event => changeRegion(event.target.value)}>
              <option value="">{t.allRegions}</option>
              {regions.map(area => <option key={area} value={area}>{area}</option>)}
            </select>
          </div>}
          <div className="field">
            <div className="tour-field-heading"><label htmlFor="booking-tour">{t.tour}</label>
              {hostedBooking && duration && <span dir="auto">{duration}</span>}
            </div>
            <select id="booking-tour" value={selected?.tour_id ?? ''} disabled={busy} onChange={event => change({ tour_id: event.target.value })}>
              {visibleTours.map(tour => <option key={tour.tour_id} value={tour.tour_id}>{tourName(tour)}</option>)}
            </select>
          </div>
        </div>
        {selected && tourDescription(selected) && <p className="tour-description">{tourDescription(selected)}</p>}
        <div className="columns booking-preferences">
          <label>{t.travellers}<input type="number" required disabled={busy} min={selected?.min_guests ?? 1} max={selected?.max_guests ?? 1000}
            value={prefs.guest_count ?? ''} onChange={event => change({ guest_count: event.target.valueAsNumber || undefined })} /></label>
          <div className="field"><label htmlFor="guide-language">{t.guideLanguage}</label>
            <select id="guide-language" required disabled={busy || !guideLanguage} value={guideLanguage}
              onChange={event => void switchGuideLanguage(event.target.value)}>
              {!guideLanguage && <option value="">{t.noLanguages}</option>}
              {selected?.guide_languages?.map(language => <option key={language} value={language}>{language}</option>)}
            </select>
          </div>
          <label>{t.departureMonth}<input type="month" required disabled={busy} value={month} onChange={event => {
            setMonth(event.target.value); setDays(null); setQuote(undefined);
          }} /></label>
        </div>
        <div className="actions"><button className="search-submit" disabled={busy || !selected || !guideLanguage}>{t.availability}</button>
          {config.conciergeEnabled && <button type="button" className="quiet" disabled={busy}
            onClick={() => void openOther()}>{t.askConcierge}</button>}</div>
      </form>
      {days && calendarStart && <section className="card booking-dates" aria-labelledby="booking-dates-title">
        <div className="dates-heading">
          <h2 id="booking-dates-title" ref={datesHeading} tabIndex={-1}>{t.dates}</h2>
          <p>{new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', calendar: 'gregory', timeZone: 'UTC' }).format(calendarStart)}</p>
        </div>
        {days.every(day => !day.departures.length) && <p>{t.noDates}</p>}
        <div className="calendar">
          {Array.from({ length: 7 }, (_, day) =>
            <span key={day} aria-hidden="true">{weekdayFormat.format(Date.UTC(2024, 0, 7 + firstWeekday + day))}</span>)}
          {Array.from({ length: calendarOffset }, (_, day) => <span key={day + 7} aria-hidden="true" />)}
          {days.map(day => <button key={day.date} type="button" disabled={!day.departures.length}
            aria-label={day.date + ' ' + (day.departures.length ? t.available : t.unavailable)}
            aria-pressed={selectedDay === day.date} onClick={() => { setSelectedDay(day.date); setQuote(undefined); }}>
            {dayNumber.format(Number(day.date.slice(-2)))}
          </button>)}
        </div>
        {selectedDay && <div className="departure-times"><h3>{t.departuresOn} {new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(selectedDay))}</h3><div className="actions">
          {days.find(day => day.date === selectedDay)?.departures.map(departure => <button key={departure} type="button"
            aria-pressed={prefs.departure === departure} disabled={busy} onClick={() => void getQuote(departure)}>
            {new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone: zone }).format(new Date(departure))}
          </button>)}</div></div>}
      </section>}
      {quote && <form className="card stack booking-quote" onSubmit={accept}>
        <h2 ref={quoteHeading} tabIndex={-1}>{t.quote}</h2>
        <div className="columns quote-amounts">
          <p>{t.total} <strong>{money(quote.invoice_amounts?.total ?? quote.amount,
            quote.invoice_amounts?.currency ?? quote.currency, locale)}</strong></p>
          <p>{t.deposit} <strong>{money(quote.invoice_amounts?.deposit ?? quote.deposit,
            quote.invoice_amounts?.currency ?? quote.currency, locale)}</strong></p>
        </div>
        <div className="quote-terms">
          <p><strong>{t.returnAt}</strong> <time dateTime={quote.return_at}>{localTime(quote.return_at, zone, locale)}</time></p>
          <p>{quote.termsTranslations?.[displayLanguage] ?? (displayLanguage === 'id' ? quote.terms_id : undefined) ?? quote.terms}</p>
        </div>
        <div className="columns">
          <label>{t.name}<input name="name" autoComplete="name" required maxLength={160} /></label>
          <label>{t.email}<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
          <div className="field"><label htmlFor="booking-mobile">{t.mobile}</label>
            <input id="booking-mobile" name="mobile" type="tel" autoComplete="tel" required maxLength={40}
              aria-describedby="mobile-hint" />
            <small id="mobile-hint">{t.mobileHint}</small>
          </div>
        </div>
        <label>{t.pickup}<input name="pickup" maxLength={300} /></label>
        <label className="consent"><input required type="checkbox" /> {t.consent}</label>
        <div className="actions"><button disabled={busy}>{t.reserve}</button></div>
      </form>}
    </>}
    {booking && !chatMode && <section className="card booking-confirmation">
      <h2 ref={bookingHeading} tabIndex={-1}>{t.booking}</h2>
      <p>{t.reference} <bdi><strong>{booking.id}</strong></bdi></p>
      <p className="booking-status" role="status">{t[booking.status] ?? booking.status}</p>
      {booking.reason && <p>{booking.reason}</p>}
      {booking.invoice && <p>{t.deadline} {localTime(booking.invoice.deadline, zone, locale)}</p>}
      <div className="actions">
        {booking.invoice && <button disabled={busy} onClick={() => void download()}>{t.invoice}</button>}
        {config.stripe && booking.status === 'AWAITING_DEPOSIT' && <button disabled={busy} onClick={() => void run(async () => {
          const checkout = await request<{ url: string }>('bookings/' + booking.id + '/checkout', 'POST', undefined, token);
          if (embedded) {
            const link = document.createElement('a');
            link.href = checkout.url; link.target = '_blank'; link.rel = 'noopener'; link.click();
          } else location.assign(checkout.url);
        })}>{t.pay}</button>}
        <button className="quiet" onClick={() => { cached('travel-booking-id', ''); cached('travel-booking-token', ''); setBooking(undefined); setQuote(undefined); }}>{t.another}</button>
      </div>
    </section>}
    </div>
  </main>;
}

createRoot(document.getElementById('root')!).render(location.pathname === '/plan' ? <TravelPlanner research={researchTrip} /> : <App />);
