import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';
import {
  BookingError, type Assignment, type Catalogue, type Interval,
  type QuoteTerms, type Resource, type Selection, type Tour, type Trip,
} from './contracts.ts';

export const MINUTE = 60_000;
const resourceEmail = z.email().max(254);

export function date(value: string): Temporal.PlainDate {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BookingError(400, 'Expected a local YYYY-MM-DD date');
  try {
    return Temporal.PlainDate.from(value);
  } catch {
    throw new BookingError(400, 'Invalid local date');
  }
}

export function instant(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) {
    throw new BookingError(400, 'Expected a UTC ISO timestamp');
  }
  try {
    return Temporal.Instant.from(value).epochMilliseconds;
  } catch {
    throw new BookingError(400, 'Invalid UTC timestamp');
  }
}

function requireValid(condition: unknown, error: string): asserts condition {
  if (!condition) throw new Error(error);
}

function validUnavailablePeriod(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('from' in value) || !('through' in value)
    || typeof value.from !== 'string' || typeof value.through !== 'string') return false;
  try {
    return Temporal.PlainDate.compare(date(value.from), date(value.through)) <= 0;
  } catch {
    return false;
  }
}

function integer(value: number, min = 0, max = 1_000_000_000): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function label(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function labels(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(label);
}

function unique(ids: string[], name: string): void {
  requireValid(ids.every(label) && new Set(ids).size === ids.length, `Invalid or duplicate ${name}`);
}

export function validateCatalogue(input: unknown): Catalogue {
  const data = structuredClone(input) as Catalogue;
  requireValid(data && label(data.revision) && label(data.timezone) && /^[A-Z]{3}$/.test(data.currency),
    'Invalid agency settings');
  new Intl.DateTimeFormat('en', { timeZone: data.timezone });
  requireValid([data.tours, data.resources, data.vehicles, data.policies, data.prices, data.itinerary, data.duty]
    .every(Array.isArray), 'Incomplete catalogue');
  unique(data.tours.map(tour => tour.tour_id), 'tour ID');
  unique(data.resources.map(resource => resource.id), 'resource ID');
  unique(data.resources.map(resource => resource.calendar_id), 'calendar ID');
  unique(data.vehicles.map(vehicle => vehicle.id), 'vehicle ID');
  unique(data.policies.map(policy => policy.policy_id), 'policy ID');
  unique(data.prices.map(rule => rule.rule_id), 'pricing rule ID');
  requireValid(data.policies.some(policy => policy.policy_id === data.default_policy_id), 'Missing agency policy');

  for (const policy of data.policies) {
    const validDeposit = policy.type === 'fixed' && integer(policy.value, 1)
      || policy.type === 'percentage' && integer(policy.value, 1, 10_000);
    requireValid(validDeposit && integer(policy.hold_minutes, 1, 7 * 1440) && label(policy.terms), 'Invalid deposit policy');
  }
  for (const item of data.itinerary) {
    requireValid(label(item.itinerary_id) && integer(item.day, 0, 30) && integer(item.sequence)
      && label(item.activity) && label(item.location)
      && (item.instructions === undefined || typeof item.instructions === 'string'), 'Invalid itinerary');
  }
  unique(data.itinerary.map(item => JSON.stringify([item.itinerary_id, item.day, item.sequence])), 'itinerary row');
  for (const duty of data.duty) {
    requireValid(data.itinerary.some(item => item.itinerary_id === duty.itinerary_id && item.day === duty.day)
      && (duty.role === 'driver' || duty.role === 'guide')
      && integer(duty.start_minute, 0, 1439) && integer(duty.end_minute, duty.start_minute + 1, 1440),
    'Invalid duty window');
  }
  for (const tour of data.tours) {
    requireValid(label(tour.name) && label(tour.region) && label(tour.vehicle_type) && labels(tour.skills)
      && typeof tour.multi_day === 'boolean' && typeof tour.active === 'boolean'
      && integer(tour.duration_minutes, 1, 30 * 1440) && integer(tour.before_minutes, 0, 1440)
      && integer(tour.after_minutes, 0, 1440) && integer(tour.notice_minutes)
      && integer(tour.min_guests, 1, 1000) && integer(tour.max_guests, tour.min_guests, 1000)
      && labels(tour.departures) && tour.departures.length > 0
      && tour.departures.every(time => /^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      && data.itinerary.some(item => item.itinerary_id === tour.itinerary_id)
      && (tour.policy_id === undefined || data.policies.some(policy => policy.policy_id === tour.policy_id)),
    `Invalid tour ${tour.tour_id}`);
    unique(tour.departures, 'departure');
    if (tour.multi_day) {
      requireValid(['driver', 'guide'].every(role =>
        data.duty.some(window => window.itinerary_id === tour.itinerary_id && window.role === role)),
      `Missing duty schedule for ${tour.tour_id}`);
    }
  }
  for (const vehicle of data.vehicles) {
    requireValid(typeof vehicle.active === 'boolean' && label(vehicle.type) && label(vehicle.region)
      && integer(vehicle.capacity, 1, 1000), 'Invalid vehicle');
  }
  for (const resource of data.resources) {
    requireValid((resource.role === 'driver' || resource.role === 'guide') && typeof resource.active === 'boolean'
      && label(resource.region) && integer(resource.priority) && labels(resource.skills) && labels(resource.languages)
      && (resource.email === undefined || resourceEmail.safeParse(resource.email).success)
      && (resource.role !== 'driver' || data.vehicles.some(vehicle => vehicle.id === resource.vehicle_id))
      && Array.isArray(resource.roster) && resource.roster.every(window =>
        integer(window.weekday, 1, 7) && integer(window.start_minute, 0, 1439)
          && integer(window.end_minute, window.start_minute + 1, 1440)), 'Invalid resource');
    requireValid(resource.unavailable === undefined || Array.isArray(resource.unavailable)
      && resource.unavailable.every(validUnavailablePeriod), 'Invalid unavailable date range for ' + resource.id);
  }
  for (const rule of data.prices) {
    requireValid(data.tours.some(tour => tour.tour_id === rule.tour_id) && /^[A-Z]{3}$/.test(rule.currency)
      && integer(rule.base) && integer(rule.per_guest) && integer(rule.priority)
      && Temporal.PlainDate.compare(date(rule.from), date(rule.through)) <= 0, 'Invalid price rule');
    requireValid(!data.prices.some(other => other !== rule && other.tour_id === rule.tour_id
      && other.currency === rule.currency && other.priority === rule.priority
      && other.from <= rule.through && rule.from <= other.through), 'Overlapping equal-priority price rules');
  }
  return data;
}

export function getTour(catalogue: Catalogue, id: string): Tour {
  const tour = catalogue.tours.find(candidate => candidate.tour_id === id && candidate.active);
  if (!tour) throw new BookingError(404, 'Tour not found');
  return tour;
}

function localMinute(day: Temporal.PlainDate, minute: number, zone: string): number {
  return day.toPlainDateTime().add({ minutes: minute }).toZonedDateTime(zone).epochMilliseconds;
}

export function tripFor(catalogue: Catalogue, tour: Tour, selection: Selection): Trip {
  const departure = instant(selection.departure);
  const local = Temporal.Instant.fromEpochMilliseconds(departure).toZonedDateTimeISO(catalogue.timezone);
  if (!tour.departures.some(time => departure === departureOn(local.toPlainDate(), time, catalogue.timezone))
    || selection.guest_count < tour.min_guests || selection.guest_count > tour.max_guests) {
    throw new BookingError(409, 'Departure or party size is unavailable');
  }
  const return_at = departure + tour.duration_minutes * MINUTE;
  const start = departure - tour.before_minutes * MINUTE;
  const end = return_at + tour.after_minutes * MINUTE;
  const duty = tour.multi_day ? catalogue.duty.filter(window => window.itinerary_id === tour.itinerary_id)
    .map(window => {
      const day = local.toPlainDate().add({ days: window.day });
      return {
        role: window.role,
        start: localMinute(day, window.start_minute, catalogue.timezone),
        end: localMinute(day, window.end_minute, catalogue.timezone),
      };
    }) : [];
  if (tour.multi_day) {
    for (const role of ['driver', 'guide'] as const) {
      const windows = duty.filter(window => window.role === role).sort((a, b) => a.start - b.start);
      windows[0].start -= tour.before_minutes * MINUTE;
      windows[windows.length - 1].end += tour.after_minutes * MINUTE;
    }
    if (duty.some(window => window.start < start || window.end > end || window.start >= window.end)) {
      throw new BookingError(409, 'Duty schedule falls outside the reservation');
    }
  }
  return { departure, return_at, start, end, zone: catalogue.timezone, duty };
}

export function departureOn(day: Temporal.PlainDate, time: string, zone: string): number | undefined {
  try {
    return day.toPlainDateTime(Temporal.PlainTime.from(time))
      .toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

function localDay(time: number, zone: string): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(time).toZonedDateTimeISO(zone).toPlainDate();
}

export function resourceUnavailable(resource: Resource, interval: Interval, zone: string): boolean {
  if (!resource.unavailable?.length) return false;
  const firstDay = localDay(interval.start, zone).toString();
  const lastDay = localDay(interval.end - 1, zone).toString();
  return resource.unavailable.some(period => period.from <= lastDay && firstDay <= period.through);
}

function rosterCovers(resource: Resource, required: Interval, zone: string): boolean {
  let coveredThrough = required.start;
  const lastDay = localDay(required.end - 1, zone);
  for (let day = localDay(required.start, zone); Temporal.PlainDate.compare(day, lastDay) <= 0; day = day.add({ days: 1 })) {
    const windows = resource.roster.filter(window => window.weekday === day.dayOfWeek)
      .sort((a, b) => a.start_minute - b.start_minute);
    for (const window of windows) {
      if (localMinute(day, window.start_minute, zone) <= coveredThrough) {
        coveredThrough = Math.max(coveredThrough, localMinute(day, window.end_minute, zone));
      }
    }
    if (coveredThrough >= required.end) return true;
  }
  return false;
}

function hasGuideSkills(resource: Resource, tour: Tour): boolean {
  return resource.role === 'guide' && tour.skills.every(skill => resource.skills.includes(skill));
}

export function guideLanguages(catalogue: Catalogue, tour: Tour): string[] {
  const languages = catalogue.resources.filter(resource =>
    resource.active && resource.region === tour.region && resource.roster.length && hasGuideSkills(resource, tour))
    .flatMap(resource => resource.languages);
  return [...new Set(languages)].sort((left, right) => left.localeCompare(right));
}

export function candidates(catalogue: Catalogue, tour: Tour, selection: Selection, trip: Trip): Assignment[] {
  const resources = catalogue.resources.filter(resource => resource.active && resource.region === tour.region)
    .filter(resource => {
      if (resourceUnavailable(resource, trip, trip.zone)) return false;
      const intervals = tour.multi_day ? trip.duty.filter(window => window.role === resource.role) : [trip];
      return intervals.every(interval => rosterCovers(resource, interval, trip.zone));
    })
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const guides = resources.filter(resource =>
    hasGuideSkills(resource, tour) && resource.languages.includes(selection.guide_language));
  const assignments: Assignment[] = [];
  for (const driver of resources.filter(resource => resource.role === 'driver')) {
    const vehicle = catalogue.vehicles.find(candidate => candidate.id === driver.vehicle_id && candidate.active
      && candidate.region === tour.region && candidate.type === tour.vehicle_type && candidate.capacity >= selection.guest_count);
    if (vehicle) {
      for (const guide of guides) assignments.push({ start: trip.start, end: trip.end, driver, guide, vehicle });
    }
  }
  return assignments;
}

export function quoteTerms(catalogue: Catalogue, tour: Tour, trip: Trip, guests: number): QuoteTerms | undefined {
  const localDay = Temporal.Instant.fromEpochMilliseconds(trip.departure).toZonedDateTimeISO(trip.zone).toPlainDate().toString();
  const rule = catalogue.prices.filter(price => price.tour_id === tour.tour_id && price.currency === catalogue.currency
    && price.from <= localDay && localDay <= price.through).sort((a, b) => b.priority - a.priority)[0];
  if (!rule) return undefined;
  const policy = catalogue.policies.find(policy => policy.policy_id === (tour.policy_id ?? catalogue.default_policy_id))!;
  const amount = rule.base + rule.per_guest * guests;
  const deposit = policy.type === 'fixed' ? policy.value : Number((BigInt(amount) * BigInt(policy.value) + 5000n) / 10_000n);
  if (deposit <= 0 || deposit > amount) return undefined;
  return {
    tour_name: tour.name, itinerary: catalogue.itinerary.filter(item => item.itinerary_id === tour.itinerary_id)
      .sort((a, b) => a.day - b.day || a.sequence - b.sequence),
    revision: catalogue.revision, rule_id: rule.rule_id, policy_id: policy.policy_id,
    currency: rule.currency, amount, deposit, terms: policy.terms, terms_id: policy.terms_id,
    termsTranslations: policy.termsTranslations, hold_minutes: policy.hold_minutes,
    items: [
      ...(rule.base ? [{ label: tour.name, quantity: 1, amount: rule.base }] : []),
      ...(rule.per_guest ? [{ label: 'Traveller charges', quantity: guests, amount: rule.per_guest * guests }] : []),
    ],
  };
}

