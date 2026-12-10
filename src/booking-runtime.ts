import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BookingError, type CalendarAdapter, type SheetsAdapter } from './contracts.ts';
import { BookingEngine } from './engine.ts';
import type { GoogleAccountConnection } from './google-agency.ts';
import type { IntegrationSettings } from './integration-settings.ts';
import { MockCalendar, MockSheets } from './mock.ts';

type GoogleConnection = SheetsAdapter & CalendarAdapter & {
  identity(): Promise<string>;
  connection(id: string): Promise<{ readable: boolean; writable: boolean }>;
  close(): Promise<void>;
};

type ActiveBooking = { engine: BookingEngine; sheets: SheetsAdapter; google?: GoogleConnection };

export type BookingEngines = {
  active(): BookingEngine;
  previousMock(): BookingEngine | undefined;
};

export class BookingRuntime {
  private readonly directory: string;
  private readonly settings: IntegrationSettings;
  private readonly connectAccount?: (connection: GoogleAccountConnection) => GoogleConnection;
  private current: ActiveBooking;
  private mock?: { engine: BookingEngine; calendar: MockCalendar };
  private activating = false;

  constructor(directory: string, settings: IntegrationSettings,
    google?: GoogleConnection, connectAccount?: (connection: GoogleAccountConnection) => GoogleConnection) {
    this.directory = directory;
    this.settings = settings;
    this.connectAccount = connectAccount;
    const mockPath = join(directory, 'booking.db');
    if (!google || existsSync(mockPath)) {
      const calendar = new MockCalendar(join(directory, 'mock-calendar.db'));
      this.mock = { calendar, engine: new BookingEngine(calendar, { path: mockPath }) };
    }
    this.current = google ? { google, engine: this.openGoogleEngine(google), sheets: google }
      : { engine: this.mock!.engine, sheets: new MockSheets() };
  }

  get currentBooking(): ActiveBooking { return this.current; }

  active(): BookingEngine { return this.current.engine; }

  previousMock(): BookingEngine | undefined { return this.current.google ? this.mock?.engine : undefined; }

  private openGoogleEngine(google: GoogleConnection): BookingEngine {
    const directory = join(this.directory, 'google');
    mkdirSync(directory, { recursive: true });
    return new BookingEngine(google, { path: join(directory, 'booking.db') });
  }

  async activateGoogleAccount(connection: GoogleAccountConnection): Promise<void> {
    if (!this.connectAccount) throw new BookingError(404, 'Google account sign-in is unavailable');
    if (this.activating) throw new BookingError(409, 'A Google account connection is already being activated');
    this.settings.checkGoogleAccount(connection);
    this.activating = true;
    let candidate: GoogleConnection | undefined;
    let newEngine: BookingEngine | undefined;
    try {
      candidate = this.connectAccount(connection);
      const previous = this.current;
      const engine = previous.google ? previous.engine : (newEngine = this.openGoogleEngine(candidate));
      await engine.refreshConnection(candidate);
      this.settings.saveGoogleAccount(connection);

      // Reauthorization keeps the same Google account, sheet, calendar and database.
      engine.replaceCalendar(candidate);
      this.current = { engine, sheets: candidate, google: candidate };
      candidate = undefined;
      newEngine = undefined;
    } finally {
      try {
        newEngine?.close();
        await candidate?.close();
      } finally {
        this.activating = false;
      }
    }
  }

  async close(): Promise<void> {
    this.current.engine.close();
    this.previousMock()?.close();
    this.mock?.calendar.close();
    await this.current.google?.close();
  }
}
