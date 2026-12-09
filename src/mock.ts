import { DatabaseSync } from 'node:sqlite';
import { BookingError, type CalendarAdapter, type CalendarEvent, type Catalogue, type Interval, type Resource, type SheetsAdapter } from './contracts.ts';

export function sampleCatalogue(): Catalogue {
  const roster = Array.from({ length: 7 }, (_, index) =>
    ({ weekday: index + 1, start_minute: 7 * 60, end_minute: 19 * 60 }));
  const driver: Resource = {
    id: 'D001', calendar_id: 'mock-driver', role: 'driver', active: true, priority: 10, region: 'Bali',
    email: 'driver@example.test',
    languages: [], skills: [], vehicle_id: 'V001', roster,
  };
  const guide: Resource = {
    ...driver, id: 'G001', calendar_id: 'mock-guide', role: 'guide', vehicle_id: undefined,
    email: 'guide@example.test',
    languages: ['English', 'Indonesian'], skills: ['nature'],
  };
  const dayTour = {
    tour_id: 'T001', name: 'Rice Terrace Walk', name_id: 'Jalan Kaki di Sawah Terasering', itinerary_id: 'I001', active: true,
    duration_minutes: 240, multi_day: false, departures: ['08:00', '14:00'], before_minutes: 30,
    after_minutes: 30, notice_minutes: 60, min_guests: 1, max_guests: 6, region: 'Bali',
    vehicle_type: 'van', skills: ['nature'],
  };
  return {
    revision: 'mock-v1', timezone: 'Asia/Makassar', currency: 'IDR', default_policy_id: 'P001',
    tours: [dayTour, {
      ...dayTour, tour_id: 'T002', name: 'Two-Day Nature Tour', itinerary_id: 'I002', multi_day: true,
      name_id: 'Tur Alam Dua Hari',
      duration_minutes: 34 * 60, departures: ['08:00'], policy_id: 'P002',
    }],
    itinerary: [
      { itinerary_id: 'I001', day: 0, sequence: 1, activity: 'Guided walk', location: 'Rice terraces' },
      { itinerary_id: 'I002', day: 0, sequence: 1, activity: 'Forest walk', location: 'Forest' },
      { itinerary_id: 'I002', day: 1, sequence: 1, activity: 'Waterfall visit', location: 'Waterfall' },
    ],
    duty: (['driver', 'guide'] as const).flatMap(role => [0, 1].map(day => ({
      itinerary_id: 'I002', day, role, start_minute: 8 * 60, end_minute: 18 * 60,
    }))),
    resources: [driver, guide],
    vehicles: [{ id: 'V001', active: true, region: 'Bali', type: 'van', capacity: 6 }],
    policies: [
      { policy_id: 'P001', type: 'percentage', value: 2500, hold_minutes: 30, terms: 'Deposit reserves the departure.',
        terms_id: 'Uang muka mengamankan jadwal keberangkatan.' },
      { policy_id: 'P002', type: 'fixed', value: 200000, hold_minutes: 30, terms: 'Fixed deposit for the multi-day tour.',
        terms_id: 'Uang muka tetap untuk tur beberapa hari.' },
    ],
    prices: [dayTour.tour_id, 'T002'].map((tour_id, index) => ({
      rule_id: `R00${index + 1}`, tour_id, currency: 'IDR', base: 800000 * (index + 1),
      per_guest: 50000, from: '2025-01-01', through: '2099-12-31', priority: 1,
    })),
  };
}

export class MockSheets implements SheetsAdapter {
  data: unknown = sampleCatalogue();

  async loadCatalogue(): Promise<unknown> {
    return structuredClone(this.data);
  }
}

export class MockCalendar implements CalendarAdapter {
  private db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (
      calendar_id TEXT NOT NULL, id TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (calendar_id, id)
    ) STRICT`);
  }

  close(): void {
    this.db.close();
  }

  async listEngagements(calendarId: string, window: Interval): Promise<CalendarEvent[]> {
    const events = this.db.prepare('SELECT id, start, end, confirmed FROM events WHERE calendar_id = ? AND start < ? AND end > ?')
      .all(calendarId, window.end, window.start) as (Interval & { id: string; confirmed: number })[];
    return events.map(event => ({ ...event, confirmed: Boolean(event.confirmed) }));
  }

  async createProvisional(calendarId: string, event: CalendarEvent): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO events(calendar_id,id,start,end) VALUES (?,?,?,?)')
      .run(calendarId, event.id, event.start, event.end);
    const stored = this.db.prepare('SELECT start, end FROM events WHERE calendar_id = ? AND id = ?')
      .get(calendarId, event.id);
    if (stored?.start !== event.start || stored.end !== event.end) {
      throw new BookingError(409, 'Calendar event identifier is already in use');
    }
  }

  async confirm(calendarId: string, id: string): Promise<void> {
    const result = this.db.prepare('UPDATE events SET confirmed = 1 WHERE calendar_id = ? AND id = ?').run(calendarId, id);
    if (!result.changes) throw new BookingError(409, 'Calendar event is missing');
  }

  async cancel(calendarId: string, id: string): Promise<void> {
    this.db.prepare('DELETE FROM events WHERE calendar_id = ? AND id = ?').run(calendarId, id);
  }
}
