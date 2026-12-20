import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { TravelPlan } from '../src/travel-planner.ts';

export type TripRequest = {
  origin: string; destinations: string[]; start: string; end: string; travelers: number; preferences: string;
};
type Result = { itinerary: TravelPlan; travelers: number };
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone: 'UTC' });
const checked = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const tourAvailability = {
  available: 'Departures found when checked',
  unavailable: 'No departures found on this date',
  unverified: 'Availability needs checking',
};

export function TravelPlanner({ research }: { research: (trip: TripRequest) => Promise<TravelPlan> }) {
  const [start, setStart] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result>();
  const heading = useRef<HTMLHeadingElement>(null);
  const params = new URLSearchParams(location.search);
  const bookingOptions = {
    ...(params.get('lang') && { lang: params.get('lang')! }),
    ...(params.get('theme') === 'dark' && { theme: 'dark' }),
  };
  const optionsQuery = new URLSearchParams(bookingOptions).toString();
  const bookingUrl = '/book' + (optionsQuery ? '?' + optionsQuery : '');

  useEffect(() => { document.title = 'Plan your trip | TripEmbed'; }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const trip = {
      origin: String(fields.get('origin')).trim(),
      destinations: String(fields.get('destinations')).split(',').map(place => place.trim()).filter(Boolean),
      start, end: String(fields.get('end')), travelers: Number(fields.get('travelers')),
      preferences: String(fields.get('preferences')).trim(),
    };
    setError('');
    if (!trip.destinations.length || trip.destinations.length > 5) {
      setError('Enter one to five destinations, separated by commas.');
      return;
    }
    setBusy(true);
    setResult(undefined);
    try {
      setResult({ itinerary: await research(trip), travelers: trip.travelers });
      requestAnimationFrame(() => heading.current?.focus());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not plan your trip. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return <main className="travel-planner" lang="en">
    <link rel="stylesheet" href="/tripembed.css" precedence="default" />
    <header className="site-header planner-header">
      <a href={bookingUrl} className="tripembed-brand">tripembed.</a>
      <a href={bookingUrl}>Book a tour</a>
    </header>
    <h1>Plan your trip</h1>
    <p className="planner-intro">Find tours, places to stay, and ways to get between your destinations.</p>
    <form className="card planner-form" onSubmit={submit} aria-busy={busy}>
      <div className="planner-fields">
        <label>Starting point <input name="origin" placeholder="City or airport" required minLength={2} maxLength={100} /></label>
        <label>Destinations <input name="destinations" placeholder="Chiang Mai, Bangkok, Koh Samui"
          aria-describedby="destinations-help" required maxLength={504} />
          <span id="destinations-help">Enter up to five places in travel order, separated by commas.</span>
        </label>
        <label>Start date <input name="start" type="date" required value={start} onChange={event => setStart(event.target.value)} /></label>
        <label>End date <input name="end" type="date" min={start || undefined} required /></label>
        <label>Travelers <input name="travelers" type="number" min={1} max={50} defaultValue={2} required /></label>
      </div>
      <label>Preferences (optional)
        <textarea name="preferences" rows={3} maxLength={400} placeholder="Budget, preferred transport, or what you’d like to do"
          aria-describedby="planner-privacy" />
        <span id="planner-privacy">Leave out contact and payment details.</span>
      </label>
      <button disabled={busy}>{busy ? 'Researching your trip…' : 'Build my itinerary'}</button>
    </form>
    {busy && <p role="status">Looking up routes, hotels, and tours. This may take up to two minutes.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {result && <section className="planner-results" aria-labelledby="itinerary-title">
      <h2 ref={heading} tabIndex={-1} id="itinerary-title">Your itinerary</h2>
      <p>Research completed {checked.format(new Date(result.itinerary.researchedAt))}. Check schedules, fares, and availability with providers before booking.</p>
      {result.itinerary.stops.map((stop, stopIndex) => <section key={stopIndex} className="planner-stop">
        <h3>{stop.place}</h3>
        <time dateTime={stop.date}>{dates.format(new Date(stop.date))}</time>
        <ul>
          {stop.items.map((item, index) => <li key={index}>
            <div>
              <span className="planner-item-type">{item.kind === 'transport' ? item.mode : item.kind}</span>
              <h4>{item.name}</h4>
              {item.details && <p>{item.details}</p>}
            </div>
            {item.kind === 'tour'
              ? <div className="planner-item-action">
                <p>{tourAvailability[item.availability]}</p>
                <a href={'/book?' + new URLSearchParams({
                  ...bookingOptions, tour_id: item.tour_id, date: stop.date, guests: String(result.travelers), from: 'planner',
                  ...(item.guide_language && { guide_language: item.guide_language }),
                })}>View tour availability</a>
              </div>
              : <a className="planner-item-action" href={item.source} target="_blank" rel="noopener noreferrer">
                Source · {new URL(item.source).hostname}
              </a>}
          </li>)}
        </ul>
      </section>)}
      {result.itinerary.gaps.length > 0 && <section className="planner-gaps">
        <h3>What still needs checking</h3>
        <ul>{result.itinerary.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>
      </section>}
    </section>}
  </main>;
}
