import { readFileSync } from 'node:fs';
import { JWT } from 'google-auth-library';
import { sampleSheetRanges } from './sample-sheets.ts';

const samples = sampleSheetRanges();
if (!process.argv.includes('--apply')) {
  process.stdout.write(JSON.stringify(samples, null, 2) + '\n');
} else {
  const path = process.env.GOOGLE_CREDENTIALS_PATH;
  const id = process.env.GOOGLE_MASTER_SPREADSHEET_ID;
  if (!path || !id) throw new Error('Set GOOGLE_CREDENTIALS_PATH and the blank test spreadsheet ID');
  let credential: { client_email?: unknown; private_key?: unknown };
  try { credential = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('Could not read the Google service-account credential file'); }
  if (typeof credential.client_email !== 'string' || typeof credential.private_key !== 'string') {
    throw new Error('Expected a Google service-account credential file');
  }
  const auth = new JWT({ email: credential.client_email, key: credential.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  const request = <T>(options: Parameters<typeof auth.request>[0]) => auth.request<T>(options).catch(error => {
    const status: unknown = error?.response?.status;
    throw new Error('Sheets setup request failed' + (typeof status === 'number' ? ' (HTTP ' + status + ')' : ''));
  });
  const root = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id);
  const layout = await request<{ sheets?: { properties: { title: string } }[] }>({
    url: root + '?fields=sheets(properties(title)', timeout: 10_000,
  });
  const existing = new Set(layout.data.sheets?.map(sheet => sheet.properties.title));
  const names = samples.map(sample => sample.range.split('!')[0]);
  const installed = names.filter(name => existing.has(name));
  if (installed.length) {
    const url = new URL(root + '/values:batchGet');
    for (const name of installed) url.searchParams.append('ranges', name);
    const sheets = await request<{ valueRanges?: { values?: unknown[][] }[] }>({ url: url.href, timeout: 10_000 });
    if (sheets.data.valueRanges?.some(range => range.values?.some(row => row.some(value => value !== '')))) {
      throw new Error('Refusing to replace populated catalogue tabs. Use a blank test spreadsheet');
    }
  }
  const missing = names.filter(name => !existing.has(name));
  if (missing.length) {
    await request({ url: root + ':batchUpdate', method: 'POST', timeout: 10_000,
      data: { requests: missing.map(title => ({ addSheet: { properties: { title } } })) } });
  }
  await request({ url: root + '/values:batchUpdate', method: 'POST', timeout: 10_000,
    data: { valueInputOption: 'RAW', data: samples } });
  console.log('Created synthetic catalogue tabs. Replace mock calendar IDs before connecting the booking engine.');
}
