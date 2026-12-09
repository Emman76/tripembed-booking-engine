import { copyFileSync, constants } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

const [, , input, output] = process.argv;
if (!input || !output) throw new Error('Usage: node scripts/restore.ts SNAPSHOT NEW_DATABASE');
const source = resolve(input);
const target = resolve(output);
if (source === target) throw new Error('Restore to a new path');
const database = new DatabaseSync(source, { readOnly: true });
try {
  const integrity = database.prepare('PRAGMA integrity_check').get();
  if (integrity?.integrity_check !== 'ok') throw new Error('Snapshot did not pass integrity_check');
} finally {
  database.close();
}
copyFileSync(source, target, constants.COPYFILE_EXCL);
console.log('Snapshot verified and restored to ' + target);
