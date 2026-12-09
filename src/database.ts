import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export const schemaVersion = 5;

export function databaseVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

export function migrateDatabase(db: DatabaseSync): void {
  const version = databaseVersion(db);
  if (version === schemaVersion) return;
  if (!Number.isInteger(version) || version < 0 || version > schemaVersion) throw new Error('Unsupported booking database version ' + version);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Booking database failed foreign-key verification');
    db.exec('PRAGMA user_version = ' + schemaVersion);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
