import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databaseVersion, schemaVersion } from '../src/database.ts';
import { IntegrationSettings } from '../src/integration-settings.ts';

const allowMigration = process.argv.includes('--allow-migration');
const data = process.env.BOOKING_DATA_DIR ?? '/app/data';
const settings = new IntegrationSettings(data);
const google = settings.activeGoogleAccount ?? settings.activeGoogle ?? process.env.GOOGLE_MASTER_SPREADSHEET_ID;
const directory = google ? join(data, 'google') : data;
const path = join(directory, 'booking.db');
if (existsSync(path)) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const version = databaseVersion(database);
    if (version !== schemaVersion && !(allowMigration && version >= 0 && version < schemaVersion)) {
      throw new Error('Booking database schema ' + version + ' is incompatible with application schema ' + schemaVersion);
    }
  } finally {
    database.close();
  }
} else if (!allowMigration) {
  throw new Error('Rollback requires an existing booking database');
}
