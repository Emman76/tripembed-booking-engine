import { DatabaseSync, backup } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { IntegrationSettings } from '../src/integration-settings.ts';

const directory = process.env.BOOKING_DATA_DIR ?? '/app/data';
const googleDirectory = join(directory, 'google');
const settings = new IntegrationSettings(directory);
const managedGoogle = settings.activeGoogleAccount ?? settings.activeGoogle;
const location = process.env.GOOGLE_MASTER_SPREADSHEET_ID || managedGoogle && existsSync(join(googleDirectory, 'booking.db'))
  ? googleDirectory : directory;
const source = new DatabaseSync(join(location, 'booking.db'), { readOnly: true });
try {
  await backup(source, join(directory, '.deploy-backup.db'));
} finally {
  source.close();
}
