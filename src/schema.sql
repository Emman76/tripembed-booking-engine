CREATE TABLE IF NOT EXISTS engine_settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS reference_snapshot (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  published_at INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

CREATE TABLE IF NOT EXISTS customer_sessions (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  preferences TEXT NOT NULL CHECK (json_valid(preferences))
) STRICT;

CREATE TABLE IF NOT EXISTS inference_budget (
  month TEXT PRIMARY KEY,
  requests INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS admin_oidc_logins (
  token_hash TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS admin_oidc_bindings (
  email TEXT PRIMARY KEY,
  subject TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL REFERENCES admin_oidc_bindings(email),
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  idle_until INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS calendar_issues (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  detected_at INTEGER NOT NULL,
  issue TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS calendar_cursors (
  calendar_id TEXT PRIMARY KEY,
  token TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS integration_checks (
  name TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  succeeded_at INTEGER,
  status TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  selection TEXT NOT NULL CHECK (json_valid(selection)),
  trip TEXT NOT NULL CHECK (json_valid(trip)),
  terms TEXT NOT NULL CHECK (json_valid(terms))
) STRICT;

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
  status TEXT NOT NULL CHECK (status IN ('HOLD_PENDING_SYNC','AWAITING_DEPOSIT','CONFIRMED','EXPIRED','EXCEPTION')),
  sync_status TEXT NOT NULL CHECK (sync_status IN ('PENDING','PROVISIONAL','CONFIRMED','CLEANUP_PENDING','CLEANED','CONFLICT','ERROR')),
  deadline INTEGER NOT NULL,
  reason TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  generation INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  start INTEGER NOT NULL,
  end INTEGER NOT NULL CHECK (end > start),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  UNIQUE (booking_id, generation)
) STRICT;

CREATE TABLE IF NOT EXISTS booking_customers (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  details TEXT NOT NULL CHECK (json_valid(details))
) STRICT;

CREATE TABLE IF NOT EXISTS booking_cancellations (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  refund_state TEXT NOT NULL CHECK (refund_state IN ('NOT_REQUIRED','APPROVED','RECORDED')),
  refund_reference TEXT
) STRICT;

DROP INDEX IF EXISTS one_active_assignment;

CREATE TABLE IF NOT EXISTS booking_schedule (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  selection TEXT NOT NULL CHECK (json_valid(selection)),
  trip TEXT NOT NULL CHECK (json_valid(trip))
) STRICT;

CREATE TABLE IF NOT EXISTS reschedules (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  original_id TEXT NOT NULL REFERENCES assignments(id),
  replacement_id TEXT NOT NULL REFERENCES assignments(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  selection TEXT NOT NULL CHECK (json_valid(selection)),
  trip TEXT NOT NULL CHECK (json_valid(trip))
) STRICT;

CREATE TABLE IF NOT EXISTS reservations (
  assignment_id TEXT NOT NULL REFERENCES assignments(id),
  resource_key TEXT NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL CHECK (end > start),
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  PRIMARY KEY (assignment_id, resource_key)
) STRICT;

CREATE INDEX IF NOT EXISTS active_reservations ON reservations(resource_key, start, end) WHERE active = 1;

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id TEXT NOT NULL UNIQUE REFERENCES bookings(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS invoice_documents (
  invoice_id INTEGER PRIMARY KEY REFERENCES invoices(id),
  template TEXT NOT NULL CHECK (json_valid(template))
) STRICT;

CREATE TABLE IF NOT EXISTS payments (
  payment_id TEXT PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  received_at INTEGER NOT NULL,
  timing TEXT NOT NULL CHECK (timing IN ('TIMELY','LATE','ADDITIONAL'))
) STRICT;

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES assignments(id),
  kind TEXT NOT NULL CHECK (kind IN ('SYNC','CONFIRM','CLEANUP','RECOVER')),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0,1)),
  UNIQUE (assignment_id, kind)
) STRICT;

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  kind TEXT NOT NULL CHECK (kind IN ('INVOICE','CONFIRMED','EXCEPTION')),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','SKIPPED')),
  UNIQUE (booking_id, kind)
) STRICT;

CREATE TABLE IF NOT EXISTS calendar_invitation_jobs (
  assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','SKIPPED'))
) STRICT;

CREATE TABLE IF NOT EXISTS operations_alerts (
  id INTEGER PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  audience TEXT NOT NULL CHECK (audience IN ('AGENCY','CUSTOMER')),
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','SKIPPED'))
) STRICT;
