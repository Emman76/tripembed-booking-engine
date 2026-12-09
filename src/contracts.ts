import type { LocalizedText } from './appearance.ts';
import type { InvoiceAmounts, InvoiceLine } from './invoice-settings.ts';

export type Role = 'driver' | 'guide';
export type Interval = { start: number; end: number };
export type Duty = { itinerary_id: string; day: number; role: Role; start_minute: number; end_minute: number };
export type ItineraryItem = { itinerary_id: string; day: number; sequence: number; activity: string; location: string; instructions?: string };
export type Tour = {
  tour_id: string; name: string; itinerary_id: string; policy_id?: string; active: boolean;
  duration_minutes: number; multi_day: boolean; departures: string[];
  before_minutes: number; after_minutes: number; notice_minutes: number;
  min_guests: number; max_guests: number; region: string; vehicle_type: string; skills: string[];
  description?: string;
  name_id?: string;
  description_id?: string;
  nameTranslations?: LocalizedText;
  descriptionTranslations?: LocalizedText;
};
export type Resource = {
  id: string; role: Role; calendar_id: string; active: boolean; region: string; priority: number;
  email?: string;
  languages: string[]; skills: string[]; vehicle_id?: string;
  roster: { weekday: number; start_minute: number; end_minute: number }[];
  unavailable?: { from: string; through: string }[];
};
export type Vehicle = { id: string; active: boolean; region: string; type: string; capacity: number };
export type Policy = { policy_id: string; type: 'fixed' | 'percentage'; value: number; hold_minutes: number; terms: string;
  terms_id?: string; termsTranslations?: LocalizedText };
export type Price = { rule_id: string; tour_id: string; currency: string; base: number; per_guest: number; from: string; through: string; priority: number };
export type Catalogue = {
  revision: string; timezone: string; currency: string; default_policy_id: string;
  tours: Tour[]; itinerary: ItineraryItem[]; duty: Duty[]; resources: Resource[];
  vehicles: Vehicle[]; policies: Policy[]; prices: Price[];
  knowledge?: { question: string; answer: string }[];
};
export type Selection = { tour_id: string; departure: string; guest_count: number; guide_language: string };
export type BookingPreferences = Partial<Selection> & { date_requested?: string };
export type Trip = Interval & { departure: number; return_at: number; zone: string; duty: (Interval & { role: Role })[] };
export type QuoteTerms = {
  tour_name: string; itinerary: ItineraryItem[]; revision: string; rule_id: string;
  policy_id: string; currency: string; amount: number; deposit: number; terms: string; hold_minutes: number;
  terms_id?: string;
  termsTranslations?: LocalizedText;
  items?: InvoiceLine[];
  invoice_amounts?: InvoiceAmounts;
};
export type Assignment = Interval & { driver: Resource; guide: Resource; vehicle: Vehicle };
export type CalendarEvent = Interval & {
  id: string; confirmed?: boolean; metadata?: Record<string, string>;
  details?: { summary: string; description: string };
};
export type Receipt = { payment_id: string; invoice_id: number; amount: number; currency: string; received_at: string };
export type Customer = { name: string; email: string; mobile: string; pickup?: string };

export interface SheetsAdapter {
  loadCatalogue(): Promise<unknown>;
}

export interface CalendarAdapter {
  freeBusy?(calendarIds: string[], window: Interval): Promise<Record<string, Interval[] | null>>;
  changes?(calendarId: string, token?: string): Promise<{ token: string; changed: boolean }>;
  listEngagements(calendarId: string, window: Interval): Promise<CalendarEvent[]>;
  createProvisional(calendarId: string, event: CalendarEvent): Promise<void>;
  backfillProvisional?(calendarId: string, event: CalendarEvent): Promise<void>;
  confirm(calendarId: string, id: string, details?: CalendarEvent['details']): Promise<void>;
  invite?(calendarId: string, id: string, interval: Interval, email: string): Promise<void>;
  inviteTogether?(id: string, interval: Interval, emails: string[]): Promise<void>;
  cancel(calendarId: string, id: string): Promise<void>;
}

export class BookingError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function overlaps(left: Interval, right: Interval): boolean {
  return left.start < right.end && right.start < left.end;
}
