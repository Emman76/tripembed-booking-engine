import { createHash } from 'node:crypto';
import { siteLanguages, type LocalizedText } from './appearance.ts';
import type { Catalogue, Resource, Role, SheetsAdapter } from './contracts.ts';

export type GoogleRequest = <T>(url: string, options?: {
  method?: 'POST' | 'PATCH' | 'DELETE'; data?: unknown; headers?: Record<string, string>;
}) => Promise<T>;
type Cell = string | number | boolean;
type Row = Record<string, Cell | undefined>;
export type SheetRanges = { range: string; values?: Cell[][] }[];

const columns = {
  Agency: 'timezone currency default_policy_id legal_name contact billing_details branding',
  Tours: 'tour_id name itinerary_id policy_id active duration_minutes multi_day departures before_minutes after_minutes notice_minutes min_guests max_guests region vehicle_type skills description image_url website_url',
  Itineraries: 'itinerary_id day sequence activity location instructions',
  DutyWindows: 'itinerary_id day role start_minute end_minute',
  Drivers: 'driver_id calendar_id active region priority vehicle_id roster name email',
  Guides: 'guide_id calendar_id active region priority languages skills roster name email',
  Vehicles: 'vehicle_id active region type capacity',
  Pricing: 'rule_id tour_id currency base per_guest from through priority',
  Policies: 'policy_id type value hold_minutes terms',
  Extras: 'extra_id tour_id description price eligibility',
  KnowledgeBase: 'category question answer source active',
  Settings: 'key value type',
};
type Tab = keyof typeof columns;
const tabs = Object.keys(columns) as Tab[];
const optionalColumns: Partial<Record<Tab, string[]>> = {
  Tours: ['name_id', 'description_id'], Policies: ['terms_id'], Drivers: ['unavailable'], Guides: ['unavailable'],
};
export const sheetHeaders = Object.fromEntries(tabs.map(tab =>
  [tab, [...columns[tab].split(' '), ...(optionalColumns[tab] ?? [])]])) as Record<Tab, string[]>;

function readRows(ranges: SheetRanges, tab: Tab, singleCalendar: boolean): Row[] {
  const values = ranges.find(range => range.range.split('!')[0].replace(/^'|'$/g, '') === tab)?.values;
  const headers = values?.[0];
  if (!headers || new Set(headers).size !== headers.length || columns[tab].split(' ').some(name => !(singleCalendar && name === 'calendar_id') && !headers.includes(name))) {
    throw new Error('Missing or invalid headers in ' + tab);
  }
  return values.slice(1).filter(row => row.some(cell => cell !== '')).map(row =>
    Object.fromEntries(headers.map((name, i) => [name, row[i]])));
}

function text(row: Row, name: string): string {
  const value = row[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected text in ' + name);
  return value.trim();
}
function optional(row: Row, name: string): string | undefined {
  return row[name] === undefined || row[name] === '' ? undefined : text(row, name);
}

function translations(row: Row, field: string): LocalizedText | undefined {
  const entries = Object.keys(siteLanguages).filter(language => language !== 'en').flatMap(language => {
    const suffix = language.toLowerCase().replaceAll('-', '_');
    const value = optional(row, field + '_' + suffix);
    return value ? [[language, value]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
function integer(row: Row, name: string): number {
  const value = row[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('Expected an integer in ' + name);
  return value;
}
function flag(row: Row, name: string): boolean {
  const value = row[name];
  if (typeof value !== 'boolean') throw new Error('Expected a checkbox in ' + name);
  return value;
}
function list(row: Row, name: string): string[] {
  return optional(row, name)?.split(',').map(part => part.trim()).filter(Boolean) ?? [];
}
function roster(value: string): Resource['roster'] {
  return value.split(',').map(part => {
    const match = /^([1-7]):([0-2]\d):([0-5]\d)-([0-2]\d):([0-5]\d)$/.exec(part.trim());
    if (!match) throw new Error('Roster must use weekday:HH:MM-HH:MM entries');
    const [, day, sh, sm, eh, em] = match.map(Number);
    if (sh > 23 || eh > 24 || (eh === 24 && em !== 0)) throw new Error('Invalid roster time');
    return { weekday: day, start_minute: sh * 60 + sm, end_minute: eh * 60 + em };
  });
}

function unavailable(row: Row, id: string): Resource['unavailable'] {
  const value = row.unavailable;
  if (value === undefined || typeof value === 'string' && !value.trim()) return undefined;
  if (typeof value !== 'string') throw new Error('Use plain text in unavailable for ' + id);
  return value.split(/[,;\n]/).map(entry => entry.trim()).filter(Boolean).map(entry => {
    const match = /^(\d{4}-\d{2}-\d{2})(?:\s*\.\.\s*(\d{4}-\d{2}-\d{2}))?$/.exec(entry);
    if (!match) throw new Error('Use YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD in unavailable for ' + id);
    return { from: match[1], through: match[2] ?? match[1] };
  });
}

export function decodeSheets(ranges: SheetRanges, singleCalendar = false): Catalogue {
  const data = Object.fromEntries(tabs.map(tab => [tab, readRows(ranges, tab, singleCalendar)])) as Record<Tab, Row[]>;
  if (data.Agency.length !== 1) throw new Error('Agency must have one row');
  const agency = data.Agency[0];
  const resource = (row: Row, role: Role): Resource => ({
    id: text(row, role + '_id'), role, calendar_id: singleCalendar ? role + ':' + encodeURIComponent(text(row, role + '_id')) : text(row, 'calendar_id'), active: flag(row, 'active'),
    region: text(row, 'region'), priority: integer(row, 'priority'), roster: roster(text(row, 'roster')),
    languages: list(row, 'languages'), skills: list(row, 'skills'), vehicle_id: optional(row, 'vehicle_id'),
    email: optional(row, 'email'), unavailable: unavailable(row, text(row, role + '_id')),
  });
  return {
    revision: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    timezone: text(agency, 'timezone'), currency: text(agency, 'currency'), default_policy_id: text(agency, 'default_policy_id'),
    tours: data.Tours.map(row => ({
      tour_id: text(row, 'tour_id'), name: text(row, 'name'), itinerary_id: text(row, 'itinerary_id'),
      policy_id: optional(row, 'policy_id'), active: flag(row, 'active'), duration_minutes: integer(row, 'duration_minutes'),
      multi_day: flag(row, 'multi_day'), departures: list(row, 'departures'), before_minutes: integer(row, 'before_minutes'),
      after_minutes: integer(row, 'after_minutes'), notice_minutes: integer(row, 'notice_minutes'),
      min_guests: integer(row, 'min_guests'), max_guests: integer(row, 'max_guests'), region: text(row, 'region'),
      vehicle_type: text(row, 'vehicle_type'), skills: list(row, 'skills'), description: optional(row, 'description'),
      name_id: optional(row, 'name_id'), description_id: optional(row, 'description_id'),
      nameTranslations: translations(row, 'name'), descriptionTranslations: translations(row, 'description'),
    })),
    itinerary: data.Itineraries.map(row => ({
      itinerary_id: text(row, 'itinerary_id'), day: integer(row, 'day'), sequence: integer(row, 'sequence'),
      activity: text(row, 'activity'), location: text(row, 'location'), instructions: optional(row, 'instructions'),
    })),
    duty: data.DutyWindows.map(row => ({
      itinerary_id: text(row, 'itinerary_id'), day: integer(row, 'day'), role: text(row, 'role') as Role,
      start_minute: integer(row, 'start_minute'), end_minute: integer(row, 'end_minute'),
    })),
    resources: [...data.Drivers.map(row => resource(row, 'driver')), ...data.Guides.map(row => resource(row, 'guide'))],
    vehicles: data.Vehicles.map(row => ({
      id: text(row, 'vehicle_id'), active: flag(row, 'active'), region: text(row, 'region'),
      type: text(row, 'type'), capacity: integer(row, 'capacity'),
    })),
    policies: data.Policies.map(row => ({
      policy_id: text(row, 'policy_id'), type: text(row, 'type') as 'fixed' | 'percentage',
      value: integer(row, 'value'), hold_minutes: integer(row, 'hold_minutes'), terms: text(row, 'terms'),
      terms_id: optional(row, 'terms_id'),
      termsTranslations: translations(row, 'terms'),
    })),
    prices: data.Pricing.map(row => ({
      rule_id: text(row, 'rule_id'), tour_id: text(row, 'tour_id'), currency: text(row, 'currency'),
      base: integer(row, 'base'), per_guest: integer(row, 'per_guest'), from: text(row, 'from'), through: text(row, 'through'),
      priority: integer(row, 'priority'),
    })),
    knowledge: data.KnowledgeBase.filter(row => flag(row, 'active')).map(row =>
      ({ question: text(row, 'question'), answer: text(row, 'answer') })),
  };
}

export class GoogleSheets implements SheetsAdapter {
  #request: GoogleRequest;
  #spreadsheetId: string;
  #singleCalendar: boolean;

  constructor(request: GoogleRequest, spreadsheetId: string, singleCalendar = false) {
    this.#request = request;
    this.#spreadsheetId = spreadsheetId;
    this.#singleCalendar = singleCalendar;
  }

  async loadCatalogue(): Promise<Catalogue> {
    const url = new URL('https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(this.#spreadsheetId) + '/values:batchGet');
    for (const tab of tabs) url.searchParams.append('ranges', tab);
    url.searchParams.set('valueRenderOption', 'UNFORMATTED_VALUE');
    const result = await this.#request<{ valueRanges: SheetRanges }>(url.href);
    return decodeSheets(result.valueRanges, this.#singleCalendar);
  }
}
