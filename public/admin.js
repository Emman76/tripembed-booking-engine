'use strict';
const at = id => document.getElementById(id);
let token = '';
let headings = {};
let authMode;
let invoiceConfiguration;
let invoiceLayout = [];
let invoiceLogo = null;
let readingLogo = false;

const bookingStatusLabels = {
  HOLD_PENDING_SYNC: 'Checking calendar',
  AWAITING_DEPOSIT: 'Awaiting deposit',
  CONFIRMED: 'Confirmed',
  EXCEPTION: 'Needs review',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
  IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed',
};
const bookingDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function staffHeaders(extra = {}) {
  return token ? { ...extra, Authorization: 'Bearer ' + token } : extra;
}

async function api(path, method = 'GET') {
  const response = await fetch('/api/v1/admin/integrations' + path, {
    method, headers: staffHeaders(),
  });
  if (!response.ok) throw new Error((await response.json()).error ?? 'Action failed');
  return response.json();
}

async function operation(path, data) {
  const response = await fetch('/api/v1/admin/' + path, {
    method: 'POST',
    headers: staffHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Action failed');
  return result;
}

function fill(id, values) {
  at(id).replaceChildren(...values.map(value => {
    const li = document.createElement('li');
    li.textContent = value;
    return li;
  }));
}

function bookingRow(booking) {
  const row = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = booking.tour;
  const departure = document.createElement('time');
  departure.dateTime = booking.departure;
  departure.textContent = bookingDateFormat.format(new Date(booking.departure));
  const status = document.createElement('span');
  status.className = 'booking-status';
  status.dataset.status = booking.status;
  status.textContent = bookingStatusLabels[booking.status] ?? booking.status;
  const details = [
    booking.archivedMock && 'Archived test booking',
    booking.refund_status,
    !booking.archivedMock && booking.invoice && 'Invoice ' + booking.invoice.number,
    booking.customer_mobile && 'Mobile ' + booking.customer_mobile,
    booking.calendar_invitation_status && {
      SENT: 'Calendar invitations requested', PENDING: 'Calendar invitations queued',
      FAILED: 'Calendar invitation failed', SKIPPED: 'Calendar invitations skipped',
    }[booking.calendar_invitation_status],
    booking.issue ?? booking.reason, ...(booking.readiness ?? []),
  ].filter(Boolean);
  const summary = document.createElement('div');
  summary.className = 'booking-summary';
  summary.append(title, departure);
  if (details.length) {
    const notes = document.createElement('p');
    notes.textContent = details.join(' · ');
    summary.append(notes);
  }
  const manage = document.createElement('button');
  manage.type = 'button';
  manage.className = 'manage-booking';
  manage.textContent = 'Manage';
  manage.dataset.bookingId = booking.id;
  manage.setAttribute('aria-controls', 'booking-action');
  manage.setAttribute('aria-label', 'Manage ' + booking.tour + ', ' + departure.textContent);
  manage.addEventListener('click', () => {
    if (at('booking-id').value !== booking.id) setActionBooking(booking.id);
    at('booking-action').hidden = false;
    syncBookingControls();
    at('operation').focus();
  });
  row.append(summary, status);
  if (!booking.archivedMock) row.append(manage);
  return row;
}

function syncBookingControls() {
  const active = at('booking-action').hidden ? '' : at('booking-id').value;
  for (const button of at('bookings').querySelectorAll('.manage-booking')) {
    button.setAttribute('aria-expanded', String(button.dataset.bookingId === active));
  }
}

function setActionBooking(id) {
  at('booking-action').reset();
  at('booking-id').value = id;
  at('operation').dispatchEvent(new Event('change'));
  syncBookingControls();
}

at('booking-id').addEventListener('change', event => setActionBooking(event.currentTarget.value));
at('close-booking-action').addEventListener('click', () => {
  at('booking-action').hidden = true;
  syncBookingControls();
  [...at('bookings').querySelectorAll('.manage-booking')]
    .find(button => button.dataset.bookingId === at('booking-id').value)?.focus();
});

function syncNavigation() {
  const links = [...document.querySelectorAll('.section-nav a:not([hidden])')];
  const current = links.find(link => link.hash === location.hash) ?? links[0];
  for (const link of links) link.removeAttribute('aria-current');
  current?.setAttribute('aria-current', 'location');
}

window.addEventListener('hashchange', syncNavigation);

async function update() {
  const [data, operations] = await Promise.all([
    api(''),
    fetch('/api/v1/admin/bookings', { headers: staffHeaders() }).then(response => {
      if (!response.ok) throw new Error('Could not load bookings');
      return response.json();
    }),
  ]);
  at('identity').textContent = (data.mode === 'mock' ? 'Mock mode · ' : '') + (data.identity ?? 'Identity unavailable');
  const openRouter = data.checks.openrouter;
  at('openrouter-last-result').hidden = !openRouter;
  at('openrouter-last-result').textContent = openRouter
    ? 'Last concierge request: ' + openRouter.status + ' · ' + new Date(openRouter.checked_at).toLocaleString() : '';
  const snapshot = data.snapshot;
  at('snapshot').textContent = snapshot.published_at
    ? (snapshot.stale ? 'Catalogue stale. Checkout paused. ' : 'Catalogue current. ') + new Date(snapshot.published_at).toLocaleString()
    : 'No catalogue has been published.';
  if (data.checks.sheets?.status === 'refresh failed') at('snapshot').textContent += ' The latest refresh failed.';
  at('resource-count').textContent = data.resources.length + ' active resource calendars · '
    + (data.calendarInvitationsEnabled ? 'Staff invitations enabled' : 'Staff invitations disabled');
  fill('checks', data.resources.flatMap(({ id, role }) => {
    const check = data.checks['calendar:' + id];
    return check ? [id + ' · ' + role + ' · ' + check.status[0].toUpperCase() + check.status.slice(1) +
      (check.succeeded_at ? ' · Last success ' + new Date(check.succeeded_at).toLocaleString() : '')] : [];
  }));
  at('bookings').replaceChildren(...operations.bookings.map(bookingRow));
  at('bookings-empty').hidden = Boolean(operations.bookings.length);
  const previous = at('booking-id').value;
  const manageable = operations.bookings.filter(booking => !booking.archivedMock);
  at('booking-id').replaceChildren(...manageable.map(booking => {
    const option = document.createElement('option');
    option.value = booking.id;
    option.textContent = booking.tour + ' · ' + booking.id;
    return option;
  }));
  if (previous && manageable.some(booking => booking.id === previous)) at('booking-id').value = previous;
  else at('booking-action').hidden = true;
  syncBookingControls();
  at('audit').hidden = !data.audit.length;
  at('audit-empty').hidden = Boolean(data.audit.length);
  fill('audit', data.audit.map(row => new Date(row.at).toLocaleString() + ' · ' + row.actor + ' · ' + row.action + ' · ' + row.outcome));
}

function options(id, values, current) {
  at(id).replaceChildren(...Object.entries(values).map(([value, name]) => new Option(name, value)));
  at(id).value = current;
}

async function loadAppearance() {
  const response = await fetch('/api/v1/admin/appearance', { headers: staffHeaders() });
  if (!response.ok) throw new Error('Could not load booking site appearance');
  const { appearance, canEdit, fonts, languages } = await response.json();
  at('appearance-panel').hidden = !canEdit;
  if (!canEdit) return;
  const names = Object.fromEntries(Object.entries(fonts).map(([key, font]) => [key, font.name]));
  options('site-language', languages, appearance.defaultLanguage);
  headings = { ...appearance.headings };
  options('heading-language', languages, appearance.defaultLanguage);
  at('booking-heading').value = headings[appearance.defaultLanguage] ?? '';
  options('body-font', names, appearance.bodyFont);
  options('heading-font', names, appearance.headingFont);
  for (const [key, value] of Object.entries(appearance.colours)) at('colour-' + key).value = value;
  at('appearance-status').textContent = '';
}

async function openDashboard() {
  await Promise.all([update(), loadAppearance(), loadInvoiceSettings(), loadIntegrationSettings()]);
  const settingsVisible = ['appearance-panel', 'invoice-settings-panel', 'integration-settings-panel']
    .some(id => !at(id).hidden);
  at('settings-panel').hidden = !settingsVisible;
  document.querySelector('.section-nav a[href="#settings-panel"]').hidden = !settingsVisible;
  at('login').hidden = true;
  at('workspace-login').hidden = true;
  at('dashboard').hidden = false;
  at('notice').textContent = '';
  syncNavigation();
  const destination = document.querySelector('.section-nav a[aria-current="location"]');
  if (destination?.hash === location.hash) at(destination.hash.slice(1)).scrollIntoView();
}

async function loadIntegrationSettings() {
  const response = await fetch('/api/v1/admin/integration-settings', { headers: staffHeaders() });
  if (!response.ok) throw new Error('Could not load connection settings');
  const { canEdit, concierge, planner, plannerConfigured, google, googleAccount, googleAccountAvailable, mailAvailable, mail } = await response.json();
  at('integration-settings-panel').hidden = !canEdit;
  if (!canEdit) return;
  for (const protocol of ['smtp', 'imap']) {
    at(protocol + '-settings').hidden = !mailAvailable;
    if (mailAvailable) showMailConnection(protocol, mail[protocol]);
  }
  at('concierge-enabled').checked = concierge.enabled;
  at('planner-enabled').checked = planner.enabled;
  at('planner-enabled').disabled = !plannerConfigured && !planner.enabled;
  at('planner-connection').hidden = plannerConfigured;
  at('openrouter-model').value = concierge.model;
  at('openrouter-fallback').value = concierge.fallbackModel;
  at('openrouter-budget').value = concierge.monthlyBudget;
  at('openrouter-request-cost').value = concierge.maxRequestCost;
  showConciergeConnection(concierge);
  at('integration-sheet').value = google.spreadsheetId;
  at('integration-google-delegate').value = google.delegateEmail;
  showGoogleConnection(google);
  at('google-account-settings').hidden = !googleAccountAvailable;
  at('google-settings').hidden = Boolean(googleAccountAvailable);
  if (googleAccount) {
    at('google-account-sheet').value = googleAccount.spreadsheetId;
    at('google-account-calendar').value = googleAccount.calendarId === 'primary' ? '' : googleAccount.calendarId;
    at('google-account-submit').textContent = 'Reconnect Google account';
    at('google-account-status').textContent = 'Connected as ' + googleAccount.email + '.';
  }
  const result = new URLSearchParams(location.search).get('google');
  if (result === 'failed') {
    at('google-account-status').textContent = 'Google connection could not be verified. Check the spreadsheet, staff emails and calendar ownership.';
  }
  if (result) {
    at('integration-settings-panel').open = true;
    history.replaceState(null, '', '/admin#settings-panel');
  }
}

at('google-account-settings').onsubmit = async event => {
  event.preventDefault();
  const button = at('google-account-submit');
  const status = at('google-account-status');
  const input = at('google-account-sheet').value.trim();
  const spreadsheetId = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]+)(?:[/?#]|$)/.exec(input)?.[1] ?? input;
  button.disabled = true;
  status.textContent = 'Opening Google sign-in…';
  try {
    const response = await fetch('/api/v1/admin/integration-settings/google-account', {
      method: 'POST', headers: staffHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ spreadsheetId, calendarId: at('google-account-calendar').value.trim() || 'primary' }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Could not start Google sign-in');
    location.assign(result.authorizationUrl);
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
};

function showConciergeConnection(concierge) {
  at('openrouter-key').placeholder = concierge.hasKey ? 'Key saved. Enter a replacement to change it.' : '';
  at('openrouter-key').value = '';
}

function showGoogleConnection(google) {
  at('integration-google-credentials').required = !google.hasCredentials;
  at('google-key-state').textContent = google.hasCredentials ? 'Credentials saved. Choose a new file to replace them.' : '';
  at('google-settings-status').textContent = google.pendingRestart ? 'Google connection saved. Restart the app to apply it.' : '';
}

async function saveConnection(event, section, readDraft, showResult, progress) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  const status = at(event.currentTarget.id + '-status');
  button.disabled = true;
  status.textContent = progress ?? (section === 'google' ? 'Checking Sheet and calendar access…' : 'Saving…');
  try {
    const body = await readDraft();
    const response = await fetch('/api/v1/admin/integration-settings/' + section, {
      method: 'PUT', headers: staffHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Could not save connection settings');
    showResult(result[section]);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

at('concierge-settings').onsubmit = event => saveConnection(event, 'concierge', () => ({
  enabled: at('concierge-enabled').checked,
  apiKey: at('openrouter-key').value,
  model: at('openrouter-model').value.trim(),
  fallbackModel: at('openrouter-fallback').value.trim(),
  monthlyBudget: Number(at('openrouter-budget').value),
  maxRequestCost: Number(at('openrouter-request-cost').value),
}), result => {
  showConciergeConnection(result);
  at('concierge-settings-status').textContent = result.enabled ? 'Concierge enabled.' : 'Concierge disabled.';
});

at('planner-settings').onsubmit = event => saveConnection(event, 'planner', () => ({
  enabled: at('planner-enabled').checked,
}), result => {
  at('planner-enabled').checked = result.enabled;
  if (!result.enabled && !at('planner-connection').hidden) at('planner-enabled').disabled = true;
  at('planner-settings-status').textContent = result.enabled ? 'Travel planner enabled.' : 'Travel planner disabled.';
});

at('google-settings').onsubmit = event => saveConnection(event, 'google', async () => {
  const file = at('integration-google-credentials').files[0];
  let credentials;
  if (file) {
    if (file.size > 20 * 1024) throw new Error('Choose a service-account JSON file under 20 KB');
    try { credentials = JSON.parse(await file.text()); }
    catch { throw new Error('The selected file is not valid JSON'); }
  }
  return { spreadsheetId: at('integration-sheet').value.trim(),
    delegateEmail: at('integration-google-delegate').value.trim(), credentials };
}, result => {
  at('integration-google-credentials').value = '';
  showGoogleConnection(result);
});

function mailFormRequirements(protocol) {
  const field = name => at(protocol + '-' + name);
  const enabled = field('enabled').checked;
  for (const name of ['host', 'port', protocol === 'smtp' ? 'from' : 'username']) field(name).required = enabled;
  at(protocol + '-settings').querySelector('button').textContent =
    (enabled ? 'Check and save ' : 'Save ') + protocol.toUpperCase();
}

function showMailConnection(protocol, settings) {
  const field = name => at(protocol + '-' + name);
  field('enabled').checked = settings.enabled;
  for (const name of ['host', 'port', 'security', 'username']) field(name).value = settings[name];
  if (protocol === 'smtp') field('from').value = settings.from;
  field('password').value = '';
  field('password').placeholder = settings.hasPassword ? 'Password saved' : '';
  field('password').setAttribute('aria-description', settings.hasPassword ? 'Leave blank to keep the password for the same login.' : '');
  mailFormRequirements(protocol);
}

for (const protocol of ['smtp', 'imap']) {
  const field = name => at(protocol + '-' + name);
  const defaultPorts = protocol === 'smtp' ? { tls: 465, starttls: 587 } : { tls: 993, starttls: 143 };
  field('enabled').onchange = () => mailFormRequirements(protocol);
  field('security').onchange = () => {
    const port = Number(field('port').value);
    if (!port || Object.values(defaultPorts).includes(port)) field('port').value = defaultPorts[field('security').value];
  };
  at(protocol + '-settings').onsubmit = event => {
    const enabled = field('enabled').checked;
    const name = protocol.toUpperCase();
    return saveConnection(event, 'mail', () => enabled ? {
      enabled, connection: { protocol, host: field('host').value.trim(), port: Number(field('port').value),
        security: field('security').value, username: field('username').value.trim(), password: field('password').value,
        ...(protocol === 'smtp' && { from: field('from').value.trim() }) },
    } : { enabled, protocol }, settings => {
      showMailConnection(protocol, settings[protocol]);
      at(protocol + '-settings-status').textContent = enabled ? name + ' connection verified and saved.' : name + ' disabled.';
    }, enabled ? 'Checking ' + name + ' connection…' : 'Saving…');
  };
}

function updateRateField() {
  const source = invoiceConfiguration.referenceCurrency;
  const target = at('invoice-currency').value;
  const foreign = target && target !== source;
  at('invoice-rate-field').hidden = !foreign;
  at('invoice-rate').required = Boolean(foreign);
  at('invoice-rate-label').textContent = 'Value of 1 ' + source + ' in ' + target;
}

function setInvoiceSectionOpen(button, fields, open) {
  fields.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}

function renderInvoiceSections(focus) {
  const { sections, required } = invoiceConfiguration;
  const rows = invoiceLayout.map((section, index) => {
    const row = document.createElement('li');
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    label.className = 'invoice-section-name';
    checkbox.type = 'checkbox';
    checkbox.checked = section.shown;
    checkbox.disabled = required.includes(section.key);
    checkbox.onchange = () => { section.shown = checkbox.checked; };
    label.append(checkbox, sections[section.key]);
    row.append(label);
    for (const [offset, direction] of [[-1, 'up'], [1, 'down']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = direction === 'up' ? 'Up' : 'Down';
      button.setAttribute('aria-label', 'Move ' + sections[section.key] + ' ' + direction);
      const next = index + offset;
      button.disabled = next < 0 || next >= invoiceLayout.length;
      button.onclick = () => {
        [invoiceLayout[index], invoiceLayout[next]] = [invoiceLayout[next], section];
        renderInvoiceSections({ next, direction });
      };
      row.append(button);
    }
    const fields = at('invoice-section-' + section.key);
    if (fields) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.id = 'invoice-edit-' + section.key;
      edit.className = 'invoice-section-edit';
      edit.setAttribute('aria-label', 'Edit ' + sections[section.key]);
      edit.setAttribute('aria-controls', fields.id);
      setInvoiceSectionOpen(edit, fields, !fields.hidden);
      edit.onclick = () => setInvoiceSectionOpen(edit, fields, fields.hidden);
      row.append(edit, fields);
    }
    return row;
  });
  at('invoice-sections').replaceChildren(...rows);
  if (focus) {
    const buttons = [...rows[focus.next].querySelectorAll('button')];
    const preferred = buttons[focus.direction === 'up' ? 0 : 1];
    (preferred.disabled ? buttons.find(button => !button.disabled) : preferred)?.focus();
  }
}

function showInvoiceLogo(message) {
  at('invoice-logo-status').textContent = message ?? (invoiceLogo ? 'Logo selected' : 'PNG or JPEG, up to 256 KB');
  at('invoice-logo-remove').hidden = !invoiceLogo;
}

async function loadInvoiceSettings() {
  const response = await fetch('/api/v1/admin/invoice-settings', { headers: staffHeaders() });
  if (!response.ok) throw new Error('Could not load invoice settings');
  invoiceConfiguration = await response.json();
  const { canEdit, settings, referenceCurrency, sections, currencies } = invoiceConfiguration;
  at('invoice-settings-panel').hidden = !canEdit;
  if (!canEdit) return;
  const names = new Intl.DisplayNames(['en'], { type: 'currency' });
  options('invoice-currency', {
    '': referenceCurrency ? 'Use tour currency (' + referenceCurrency + ')' : 'Use tour currency',
    ...Object.fromEntries(currencies.map(code => [code, code + ' · ' + names.of(code)])),
  }, settings.currency ?? '');
  at('invoice-currency').disabled = !referenceCurrency;
  at('invoice-rate').value = settings.sourceCurrency === referenceCurrency ? settings.exchangeRate ?? '' : '';
  at('invoice-tax').value = settings.taxRateBps / 100;
  at('invoice-tax-name').value = settings.taxName ?? '';
  at('invoice-payment-instructions').value = settings.paymentInstructions ?? '';
  at('invoice-additional-terms').value = settings.additionalTerms ?? '';
  at('invoice-issuer-name').value = settings.issuerName;
  at('invoice-issuer-details').value = settings.issuerDetails;
  at('invoice-header').value = settings.headerText;
  at('invoice-footer').value = settings.footerText;
  invoiceLogo = settings.logo;
  invoiceLayout = [
    ...settings.layout.map(key => ({ key, shown: true })),
    ...Object.keys(sections).filter(key => !settings.layout.includes(key)).map(key => ({ key, shown: false })),
  ];
  showInvoiceLogo();
  renderInvoiceSections();
  updateRateField();
}

function invoiceDraft() {
  return {
    currency: at('invoice-currency').value || null,
    sourceCurrency: invoiceConfiguration.referenceCurrency,
    exchangeRate: at('invoice-rate').required ? at('invoice-rate').value.trim() : null,
    taxRateBps: Math.round(Number(at('invoice-tax').value) * 100),
    taxName: at('invoice-tax-name').value,
    paymentInstructions: at('invoice-payment-instructions').value,
    additionalTerms: at('invoice-additional-terms').value,
    issuerName: at('invoice-issuer-name').value,
    issuerDetails: at('invoice-issuer-details').value,
    headerText: at('invoice-header').value,
    footerText: at('invoice-footer').value,
    logo: invoiceLogo,
    layout: invoiceLayout.filter(section => section.shown).map(section => section.key),
  };
}

async function submitInvoiceSettings(preview) {
  const form = at('invoice-settings');
  if (readingLogo || !form.reportValidity()) return;
  const buttons = [at('invoice-save'), at('invoice-preview')];
  buttons.forEach(button => { button.disabled = true; });
  at('invoice-status').textContent = '';
  try {
    const response = await fetch('/api/v1/admin/invoice-settings' + (preview ? '/preview' : ''), {
      method: preview ? 'POST' : 'PUT',
      headers: staffHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(invoiceDraft()),
    });
    if (!response.ok) throw new Error((await response.json()).error ?? 'Could not apply invoice settings');
    if (preview) {
      const url = URL.createObjectURL(await response.blob());
      const download = document.createElement('a');
      download.href = url;
      download.download = 'invoice-preview.pdf';
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      at('invoice-status').textContent = 'Preview downloaded.';
    } else {
      invoiceConfiguration.settings = (await response.json()).settings;
      at('invoice-status').textContent = 'Invoice settings saved.';
      void update().catch(() => {});
    }
  } catch (error) {
    at('invoice-status').textContent = error.message;
  } finally {
    buttons.forEach(button => { button.disabled = false; });
  }
}

at('invoice-currency').onchange = () => {
  const settings = invoiceConfiguration.settings;
  at('invoice-rate').value = settings.currency === at('invoice-currency').value &&
    settings.sourceCurrency === invoiceConfiguration.referenceCurrency ? settings.exchangeRate ?? '' : '';
  updateRateField();
};
at('invoice-logo').onchange = event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 256 * 1024) {
    input.value = '';
    readingLogo = false;
    showInvoiceLogo('Choose a PNG or JPEG up to 256 KB.');
    return;
  }
  readingLogo = true;
  const reader = new FileReader();
  reader.onloadend = () => {
    if (input.files[0] !== file) return;
    readingLogo = false;
    if (typeof reader.result === 'string') invoiceLogo = reader.result;
    input.value = '';
    showInvoiceLogo(reader.error ? 'Could not read the selected logo.' : undefined);
  };
  reader.readAsDataURL(file);
};
at('invoice-logo-remove').onclick = () => {
  invoiceLogo = null;
  readingLogo = false;
  at('invoice-logo').value = '';
  showInvoiceLogo();
};
at('invoice-tax').oninvalid = () => {
  at('invoice-settings-panel').open = true;
  setInvoiceSectionOpen(at('invoice-edit-taxes'), at('invoice-section-taxes'), true);
};
at('invoice-settings').onsubmit = event => {
  event.preventDefault();
  void submitInvoiceSettings(false);
};
at('invoice-preview').onclick = () => { void submitInvoiceSettings(true); };

async function startAdmin() {
  try {
    const response = await fetch('/api/v1/admin/auth');
    if (!response.ok) throw new Error('Could not load back-office sign-in.');
    const status = await response.json();
    authMode = status.mode;
    if (status.authenticated) {
      await openDashboard();
      return;
    }
    at('login').hidden = authMode !== 'token';
    at('workspace-login').hidden = authMode !== 'google';
    const issue = new URLSearchParams(location.search).get('signin');
    if (issue) {
      history.replaceState(null, '', '/admin');
      at('notice').textContent = {
        denied: 'This Workspace account does not have back-office access.',
        unavailable: 'Workspace sign-in is temporarily unavailable. Try again shortly.',
        failed: 'Sign-in could not be completed. Please try again.',
      }[issue] ?? 'Sign-in could not be completed.';
    }
  } catch (error) {
    at('notice').textContent = error.message;
  }
}
void startAdmin();

at('login').addEventListener('submit', async event => {
  event.preventDefault();
  token = at('token').value;
  at('token').value = '';
  try {
    await openDashboard();
  } catch (error) {
    token = '';
    at('notice').textContent = error.message;
  }
});
at('logout').onclick = async () => {
  at('logout').disabled = true;
  try {
    if (authMode === 'google') {
      const response = await fetch('/api/v1/admin/logout', { method: 'POST' });
      if (!response.ok) throw new Error('Could not sign out. Please retry.');
    }
    location.replace('/admin');
  } catch (error) {
    at('notice').textContent = error.message;
    at('logout').disabled = false;
  }
};

at('heading-language').onchange = event => {
  at('booking-heading').value = headings[event.target.value] ?? '';
};
at('booking-heading').oninput = event => {
  headings[at('heading-language').value] = event.target.value;
};

at('appearance').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  at('appearance-status').textContent = '';
  try {
    const response = await fetch('/api/v1/admin/appearance', {
      method: 'PUT',
      headers: staffHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        defaultLanguage: at('site-language').value,
        bodyFont: at('body-font').value, headingFont: at('heading-font').value,
        colours: Object.fromEntries(['background', 'surface', 'text', 'accent'].map(key => [key, at('colour-' + key).value])),
        headings,
      }),
    });
    if (!response.ok) throw new Error((await response.json()).error ?? 'Could not save appearance');
    at('appearance-status').textContent = 'Booking site appearance saved.';
    await update();
  } catch (error) {
    at('appearance-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

function action(id, path, summary) {
  const button = at(id);
  const feedback = button.closest('section').querySelector('.action-status');
  button.onclick = async () => {
    button.disabled = true;
    feedback.textContent = '';
    try {
      feedback.textContent = summary(await api(path, 'POST'));
      await update();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
action('refresh', '/sheets/refresh', () => 'Catalogue refreshed.');
action('calendars', '/calendars/check', () => 'Calendar checks complete.');
action('retry', '/queue/retry', result => result.queued + ' pending jobs moved forward.');

function bindForm(id, run) {
  const form = at(id);
  const feedback = form.closest('section').querySelector('.action-status');
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    feedback.textContent = '';
    try {
      await run();
      feedback.textContent = 'Action recorded.';
      await update();
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
at('operation').onchange = () => {
  const method = at('operation').value;
  at('departure-field').hidden = method !== 'reschedule';
  at('approve-refund-field').hidden = method !== 'cancel';
  at('operation-value-field').hidden = method === 'refund/approve';
  at('operation-value-label').textContent = method === 'refund' ? 'Refund reference' : 'Reason';
};
bindForm('booking-action', () => {
  const method = at('operation').value;
  const input = at('operation-value').value;
  const data = {
    reschedule: { departure: at('departure').value, reason: input },
    cancel: { reason: input, approve_refund: at('approve-refund').checked },
    'refund/approve': {},
    refund: { reference: input },
  }[method];
  return operation('bookings/' + encodeURIComponent(at('booking-id').value) + '/' + method, data);
});
bindForm('deposit', () => operation('payments/reconcile', {
  invoice_number: at('invoice-id').value.trim(), payment_id: at('payment-id').value,
  amount: at('amount').valueAsNumber, currency: at('currency').value.toUpperCase(), received_at: at('receipt').value,
}));
bindForm('manual-booking', () => operation('bookings', {
  tour_id: at('manual-tour').value, departure: at('manual-departure').value,
  guest_count: at('manual-count').valueAsNumber, guide_language: at('manual-language').value,
  customer: { name: at('manual-name').value, email: at('manual-email').value, mobile: at('manual-mobile').value,
    pickup: at('manual-pickup').value.trim() || undefined },
  accepted: at('manual-consent').checked,
}));
