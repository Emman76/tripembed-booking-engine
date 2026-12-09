import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultAppearance } from '../src/appearance.ts';
import { BookingEngine } from '../src/engine.ts';
import { MockCalendar, MockSheets } from '../src/mock.ts';

test('online backup restores bookings to a new database without overwriting existing data', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'travelagent-backup-'));
  const snapshot = join(directory, '.deploy-backup.db');
  const restoredPath = join(directory, 'restored.db');
  const parse = (script: string) => fileURLToPath(new URL('../scripts/' + script, import.meta.url));
  const clock = () => Date.parse('2030-01-30T00:00:00Z');
  const calendar = new MockCalendar();
  const engine = new BookingEngine(calendar, { path: join(directory, 'booking.db'), clock });
  try {
    await engine.refresh(new MockSheets());
    const appearance = { ...defaultAppearance, headings: { en: 'Explore the island', id: 'Jelajahi pulau' } };
    engine.saveSiteAppearance(appearance, 'operator-test');
    const quote = await engine.createQuote({
      tour_id: 'T001', departure: '2030-01-31T00:00:00Z', guest_count: 2, guide_language: 'English',
    });
    const booking = await engine.accept(quote.quote_token);
    await engine.runJobs();
    const env = { ...process.env, BOOKING_DATA_DIR: directory, GOOGLE_MASTER_SPREADSHEET_ID: '' };
    execFileSync(process.execPath, [parse('check-schema.ts')], { env, stdio: 'pipe' });
    execFileSync(process.execPath, [parse('backup.ts')], {
      env,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [parse('restore.ts'), snapshot, restoredPath], { stdio: 'pipe' });
    assert.throws(() => execFileSync(process.execPath, [parse('restore.ts'), snapshot, restoredPath], { stdio: 'pipe' }));
    const restored = new BookingEngine(calendar, { path: restoredPath, clock });
    try {
      assert.equal(restored.status(booking.id, booking.booking_token).status, 'AWAITING_DEPOSIT');
      assert.deepEqual(restored.siteAppearance(), appearance);
    } finally {
      restored.close();
    }
    const future = new DatabaseSync(restoredPath);
    future.exec('PRAGMA user_version = 999');
    future.close();
    assert.throws(() => new BookingEngine(calendar, { path: restoredPath, clock }), /Unsupported booking database version/);
  } finally {
    engine.close();
    calendar.close();
    rmSync(directory, { recursive: true });
  }
});
