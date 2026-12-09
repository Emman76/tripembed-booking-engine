import { GoogleMcp } from '../src/google-mcp.ts';
import { validateCatalogue } from '../src/catalogue.ts';

const { GOOGLE_CREDENTIALS_PATH, GOOGLE_MASTER_SPREADSHEET_ID } = process.env;
if (!GOOGLE_CREDENTIALS_PATH || !GOOGLE_MASTER_SPREADSHEET_ID) {
  throw new Error('Set GOOGLE_CREDENTIALS_PATH and GOOGLE_MASTER_SPREADSHEET_ID');
}
const adapter = await GoogleMcp.connect(GOOGLE_CREDENTIALS_PATH, GOOGLE_MASTER_SPREADSHEET_ID);
try {
  const catalogue = validateCatalogue(await adapter.loadCatalogue());
  let ready = true;
  for (const resource of catalogue.resources.filter(candidate => candidate.active)) {
    const access = await adapter.connection(resource.calendar_id).catch(() => ({ readable: false, writable: false }));
    console.log(resource.id + ' · ' + (access.writable ? 'read/write' : access.readable ? 'read only' : 'unavailable'));
    ready &&= access.writable;
  }
  if (!ready) process.exitCode = 1;
} finally {
  await adapter.close();
}
