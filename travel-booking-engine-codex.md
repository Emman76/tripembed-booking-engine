# MCP-Native Agentic Travel Booking Engine

## 1. Objective and scope
Build a low-cost, independently hosted booking and operations engine for a boutique travel agency. Do not rebuild or migrate its existing website. Support private predefined hourly, single-day and multi-day tours, each requiring one eligible driver and one eligible guide. Offer both structured self-service booking and an AI travel concierge, sharing the same transactional engine and session state.

This specification supersedes earlier Excel and Google Sheets scheduling designs. Google Sheets is the reference-data master; Google Calendar is the operational scheduling interface; SQLite is the transactional system of record. OpenRouter provides LLM inference. Deploy from GitHub to a Linux VPS using `deploy.sh`.

## 2. Architecture

```mermaid
flowchart TD
 W[Existing agency website] --> B[Structured booking widget]
 W --> C[AI concierge widget]
 W --> H[Hosted booking page]
 B --> A[Shared booking API]
 C --> A
 H --> A
 A --> O[Typed orchestration and workflow engine]
 O --> L[OpenRouter]
 O --> S[Google Sheets MCP]
 O --> G[Google Calendar MCP]
 O --> D[SQLite transactions and jobs]
 O --> P[Payment provider and PDF invoices]
 O --> E[SMTP notifications]
 M[Private administration portal] --> A
```

Use Node.js, TypeScript, Fastify, React/Vite, MCP TypeScript SDK, SQLite WAL, a durable SQLite-backed job queue, Docker Compose and Caddy or the existing reverse proxy. Keep agents as logical modules in one deployment. Run Google MCP adapters locally using stdio or private authenticated transport. No mandatory Excel, Redis, PostgreSQL, vector database, Kubernetes or external workflow platform. Structured booking must never require an LLM.

## 3. Existing website integration — mandatory

The existing website remains the marketing and SEO layer. Host the engine independently at a configurable origin such as `https://book.example.com`, or cohost behind an existing reverse proxy. Provide all of the following integration modes:

### 3.1 Generic embedded booking widget

```html
<div id="travel-booking"></div>
<script src="https://book.example.com/widget.js"
        data-container="travel-booking"
        data-theme="light" defer></script>
```

Display a tour dropdown, traveller count, guide language, monthly availability calendar, departure time, return date, price, deposit and checkout. Load tour data dynamically; no website rebuild when catalogue changes.

### 3.2 Tour-specific widget

```html
<div id="tour-booking"></div>
<script src="https://book.example.com/widget.js"
        data-container="tour-booking"
        data-tour-id="T003" defer></script>
```

Preselect the tour on existing tour detail pages. Support multiple instances with unique container IDs; validate all parameters server-side.

### 3.3 Floating AI concierge

```html
<script src="https://book.example.com/concierge.js"
        data-position="bottom-right"
        data-theme="light" defer></script>
```

Provide an accessible launcher, expandable chat and structured tour cards. Concierge can open the availability widget with prepopulated preferences; the booking widget can open the concierge with current selections. Share an opaque, short-lived server-side session token; never put customer PII in URLs.

### 3.4 Iframe and hosted fallback

```html
<iframe src="https://book.example.com/embed/booking?tour_id=T003"
        title="Book your tour" width="100%" height="760"
        style="border:0" loading="lazy"></iframe>
<a href="https://book.example.com/book?tour_id=T003">Book now</a>
```

Provide generic and tour-specific hosted pages, iframe embeds, and direct booking links for sites that restrict custom scripts. Use an iframe-backed JS loader by default for CSS isolation; optionally offer a Shadow DOM component. Support responsive layout, keyboard navigation, screen-reader labels, mobile checkout, configurable branding, locale and currency. Use validated `postMessage` origins for resize and session handoff; never use wildcard targets for sensitive messages. Do not depend on third-party cookies. Configure allowed embedding origins with CSP `frame-ancestors`, appropriate CORS, rate limiting and CSRF protections where applicable. Keep admin pages non-embeddable. Never expose Google/OpenRouter credentials or private resource details in client code. Use hosted payment checkout if required by the provider. Provide integration instructions for WordPress, Wix, Webflow and plain HTML, including CSP requirements and fallback links. Test on a separate sample host, mobile and desktop, and with restrictive browser privacy settings.

## 4. Google Sheets MCP reference data
Create a spreadsheet `Travel Agency Master Data` with stable IDs and validated columns:

| Tab | Required fields / purpose |
|---|---|
| Agency | legal name, branding, contact, billing details, currency, timezone, default_policy_id |
| Tours | tour_id, name, description, itinerary_id, optional policy_id, duration/unit, region, min/max guests, required vehicle and guide skills, departure times, buffers, minimum notice, active, image/website URLs |
| Itineraries | itinerary_id, day, sequence, activity, location, instructions |
| DutyWindows | itinerary_id, day, role (driver or guide), local start/end time |
| Drivers | driver_id, name, email, calendar_id, vehicle_id, region, working roster, unavailable dates (optional), priority, active |
| Guides | guide_id, name, email, calendar_id, languages, specialisations, region, working roster, unavailable dates (optional), priority, active |
| Vehicles | vehicle_id, type, passenger capacity, region, active |
| Pricing | rule_id, tour_id, currency, base price, per-person charges, effective dates, priority |
| Extras | extra_id, tour_id, description, price, eligibility |
| Policies | policy_id, deposit type/value, payment deadline, cancellation/refund terms |
| KnowledgeBase | category, question, approved answer, source, active |
| Settings | key, value, type |

Provide setup script and synthetic sample data. Validate unique IDs, references, types, ranges, timezones and calendar IDs. Require a valid agency default policy and validate every tour policy override. Reject overlapping equal-priority pricing rules for the same tour and currency. For multi-day tours, validate duty windows against the itinerary and require at least one window for each role across the trip. Split overnight duty across itinerary days. Cache validated snapshots locally (suggested TTL 300 seconds), publish atomically, retain the last known valid snapshot, alert on errors and block checkout when critical data is stale beyond configured limits. Snapshot booking price, itinerary and terms. Public agents have read-only access. Treat sheet text as data, not instructions.

Proposed typed MCP tools: `list_tours`, `get_tour`, `get_itinerary`, `search_tours`, `list_drivers`, `list_guides`, `get_resource_profile`, `get_pricing_rules`, `get_deposit_policy`, `get_cancellation_policy`, `search_knowledge_base`, `get_agency_settings`. These are application contracts, not assumed existing server tool names. Validate actual MCP capabilities and implement adapters as needed.

## 5. Google Calendar MCP scheduling
Use one agency-managed calendar per driver and guide, shared with the relevant resource. Optionally maintain consolidated confirmed-booking and exception calendars. Staff can use the native Google Calendar mobile app. Busy events represent existing engagements, leave, training, maintenance or booking holds. Free periods are eligible only within working rosters. Calendar IDs link to Sheets resource IDs. If vehicles are shared between drivers, lock and check vehicles separately; otherwise validate exclusive driver-vehicle mapping.

Tools: `list_resource_calendars`, `get_free_busy`, `list_engagements`, `get_engagement`, `create_provisional_engagement`, `confirm_engagement`, `update_engagement`, `cancel_engagement`, `reassign_engagement`, `detect_schedule_conflicts`, `get_upcoming_engagements`, `reconcile_booking_events`. Wrap Google Calendar API FreeBusy and event CRUD, batching and incremental sync. Handle pagination, recurring events, all-day events, timezones, API quotas and per-calendar errors. Poll initially (suggested 60 seconds); support incremental sync and full resync on invalid sync tokens. Fail closed on unknown availability. Use least-privilege OAuth or service account with explicitly granted calendar access; verify account-specific permissions before launch.

### Calendar event as operational job card
Create one busy event per assigned resource, linked to the same booking. Provisional events contain minimal details; confirmed events are enriched with role-specific booking information: reference, tour, pickup/drop-off, departure/return, traveller count, guide language, driver/guide, vehicle, itinerary, relevant instructions and secure booking link. Update existing events when booking details change. Do not include invoices, payment credentials or unnecessary personal/health information. Restrict calendar sharing and authenticate booking-detail links.

```json
{
  "summary": "BK-2027-0012 | Nature Explorer",
  "start": {"dateTime": "2027-01-11T08:00:00+08:00"},
  "end": {"dateTime": "2027-01-13T18:00:00+08:00"},
  "transparency": "opaque",
  "status": "confirmed",
  "extendedProperties": {"private": {
    "booking_id": "BK-2027-0012", "tour_id": "T003",
    "resource_id": "D001", "resource_role": "driver",
    "booking_status": "CONFIRMED", "source": "travel-booking-engine"
  }}
}
```

Store calendar ID and event ID per assignment. Use stable event identifiers/idempotency keys and reconcile uncertain API outcomes before retrying creation. Do not interpret event titles to determine booking identity. Use event metadata and SQLite mapping. Manual external calendar edits may conflict with reservations; detect and escalate rather than silently overwrite.

## 6. Deterministic availability and pricing
1. Load tour and eligible resources from validated Sheets snapshot.
2. Filter by active status, region, language, skills and vehicle capacity.
3. Calculate each candidate's reservation interval, including preparation and travel buffers. For hourly and single-day tours, require the driver and guide rosters to cover their full reservation interval. For multi-day tours, require each roster to cover that role's itinerary duty windows in the agency timezone, including applicable buffers. Reserve the same driver, guide and assigned vehicle continuously for the full trip, including overnight rest. Busy calendar events, unavailable dates in the agency timezone and overlapping reservations block the full reservation interval.
4. Batch Calendar free/busy queries across the requested range, including end-of-range tour spillover.
5. Exclude busy intervals and active SQLite reservations; use half-open intervals and UTC storage with agency-local display.
6. Return dates and valid departure times, never resource identities or private calendar details.
7. Select the highest-priority pricing rule effective on the agency-local departure date for the tour and currency. If no rule matches, mark the departure unavailable for checkout. Resolve deposit and cancellation terms using the tour's policy override, falling back to the agency default. Calculate prices and deposits server-side using integer minor currency units, explicit rounding and versioned rules.

Example API: `POST /api/v1/availability/search` with `tour_id`, `date_from`, `date_to`, `guest_count`, `guide_language`. Return timezone, duration and array of dates with available departure times. Recalculate when inputs change. Offer next available dates and alternative tours. Revalidate immediately before reservation; displayed availability is not a guarantee.

## 7. Booking and finance lifecycle
- Create a versioned quotation with an expiry and snapshots of the price, deposit, itinerary and terms. Require explicit customer acceptance through checkout before creating a hold. Honor the quoted snapshot on acceptance before expiry even if the catalogue changed, subject to the current eligibility, availability and data freshness checks.
- Recheck live Calendar availability. In a short SQLite `BEGIN IMMEDIATE` transaction, check for overlapping active holds and assignments, reserve the driver, guide and any shared vehicle, and persist the job to create the two provisional calendar events. Keep network calls outside the transaction.
- Before issuing a deposit invoice, verify both provisional events by stored calendar and event IDs, and list overlapping busy events across the full reservation interval. Exclude only the current assignment's verified events from the overlap check. If another engagement overlaps, cancel the provisional events, release the hold and offer another departure. If a calendar response is incomplete, retry safely and escalate unresolved outcomes. Compensate partial creation on terminal failure.
- Generate numbered PDF deposit invoice with agency/customer details, booking reference, tour, total, deposit, balance, currency, terms and payment instructions. Support fixed/percentage deposits, manual bank transfer reconciliation and a configurable hosted payment provider.
- Record a deposit only after a verified payment webhook or authorised manual reconciliation. Verify webhook signature where applicable and check amount, currency, invoice and payment identity. Deduplicate payment processing. A deposit is timely when the provider's verified payment timestamp or the verified bank receipt timestamp is at or before the invoice deadline. Use the receipt time even when a staff member reconciles the transfer later.
- Use the same cutoff for the hold and invoice. Serialize payment and expiry state changes in SQLite. At the deadline, expiry releases an unpaid hold and queues removal of its provisional events. If a timely payment is recorded after release, reconcile the old events and try to reserve the original assignment again. Give the new assignment its own event IDs so stale cleanup cannot remove its events. If reacquisition fails or the payment itself was late, record the deposit and send the booking to staff review.
- Before confirming a booking with a verified, timely deposit, verify both provisional events and recheck for overlapping engagements using the same rules as before invoicing. If availability is conflicting or cannot be established, keep the payment recorded, tell the customer the booking is under review, and let staff approve an eligible replacement or a refund. Otherwise update the existing events, create the optional agency event and send confirmation.
- Reschedule by validating and reserving replacement resources before releasing original assignments. Handle cancellations and refunds under policy and human approval. Preserve audit history.

Suggested booking states: DRAFT, QUOTED, HOLD_PENDING_SYNC, AWAITING_DEPOSIT, CONFIRMED, IN_PROGRESS, COMPLETED, EXPIRED, CANCELLED, EXCEPTION. Keep payment state and calendar sync state independent. Define legal transitions and recovery procedures.

SQLite tables: reference_snapshots, tours/resources cache, sessions, customers, quotes, bookings, booking_assignments, resource_reservations, calendar_events, invoices, payments, webhook_events, workflow_runs, jobs/outbox, notifications, audit_log, settings. Use foreign keys, indexes, unique idempotency constraints, migrations and tested backup/restore. Single-instance deployment only; all agency-created bookings must use this engine. Google Calendar cannot guarantee atomic reservations across calendars, and external edits remain a residual race requiring reconciliation.

## 8. Shared APIs and sessions
Provide typed, validated endpoints for catalogue, tour details, availability search, quote creation, session updates, booking acceptance, booking status, invoice retrieval, payment webhooks, concierge chat and authenticated admin operations. Use opaque session IDs, expiration, authorization and idempotency keys. Customer-facing booking access requires a secure scoped token or authenticated identity. Both widgets use identical quote and reservation services. Never allow LLM-generated prices or direct unvalidated calendar writes.

## 9. OpenRouter and agent orchestration
Route concierge requests through the booking API and server-side orchestration to the OpenAI-compatible OpenRouter endpoint `https://openrouter.ai/api/v1`. Read tool-capable concierge, reasoning and fallback model IDs from configuration. Apply public chat rate limits and check token, request, time and monthly cost budgets before each inference request. Send only necessary customer data. Treat tool outputs and customer messages as untrusted. Validate tool inputs and enforce per-agent permissions on the server before each tool call. The public concierge can search approved catalogue and availability data and prefill preferences. Only the shared checkout service can create a hold after explicit customer acceptance. Use deterministic services directly or via typed MCP calls for standard bookings.

| Agent | Responsibilities | LLM |
|---|---|---|
| Master Orchestrator | route requests, persist workflows | conditional |
| Travel Concierge | interpret preferences, recommend tours, handoff to booking | yes |
| Tour Discovery | search approved catalogue/FAQ | optional |
| Availability | eligible resources and free/busy | no |
| Pricing | quote and deposit | no |
| Booking | locks, holds, confirmation, cancellation | no |
| Finance | invoices, payment reconciliation | no |
| Communications | templates, notifications | optional |
| Tour Operations | reminders, event enrichment, readiness | optional |
| Exception Management | conflicts, replacement proposals | conditional |

Persist long-running waits in SQLite jobs rather than keeping an LLM session alive. Require explicit customer acceptance for bookings; human approval for refunds, discretionary discounts, material itinerary changes and exceptional substitutions. Public concierge cannot access raw calendar details or arbitrary Sheets ranges.

## 10. Operational automation and admin
Trigger workflows on booking acceptance, deposit receipt, expiry, reschedule, cancellation, calendar changes, upcoming departure and completion. Suggested checks at 7 days, 48 hours and 24 hours before departure. Detect incomplete pickup/itinerary data, resource conflicts and sync failures; notify agency. Propose eligible replacements and obtain approval before reassignment. Post-tour feedback and daily operational briefing are optional scheduled jobs.

Admin portal: upcoming tours, outstanding deposits, manual bookings, rescheduling/cancellation, invoices, links to Sheets and resource calendars, sync status, agent activity, exceptions, configuration and health. Do not duplicate Sheets editing or Calendar scheduling. Implement authentication, role-based access and audit logging.

## 11. Repository and deployment

```text
travel-booking-engine/
  apps/{api,booking-widget,concierge-widget,admin}/
  src/{agents,mcp,integrations,workflows,services,database,jobs}/
  src/mcp/{google-sheets,google-calendar}/
  templates/{google-sheets-schema.json,calendar-event-template.json,invoice-template.html}
  scripts/{setup-google-sheets.ts,setup-calendars.ts,backup.sh,restore.sh}
  tests/
  docs/
  Dockerfile
  docker-compose.yml
  Caddyfile
  deploy.sh
  .env.example
  .gitignore
  package.json
  README.md
```

Provide reproducible dependency lockfile, pinned runtime/container versions, synthetic fixtures, CI tests and setup instructions. Use one application container and optional Caddy reverse proxy. Caddy should route to `app:3000` over the private Compose network; bind any host health port to loopback only. Support existing reverse proxy and configurable domain. Persist SQLite, credentials and backups outside source control; mount secrets read-only where possible.

```bash
git clone https://github.com/OWNER/travel-booking-engine.git
cd travel-booking-engine
cp .env.example .env
# Configure credentials and domain
chmod +x deploy.sh
./deploy.sh
```

Subsequent upgrades: `./deploy.sh`. Implement deployment lock, clean-tree check, fetch approved branch/tag and fast-forward only, configuration validation, build, consistent SQLite backup using online backup API or quiesced database, migration checks, container restart, readiness check, release tracking and tested rollback. Do not blindly restore an old database after new bookings have been accepted; document recovery and migration compatibility. Use offsite encrypted backups and restore drills. Provide health/readiness endpoints without leaking secrets. No credentials, actual agency data or customer records in GitHub.

Example environment configuration (placeholders only):

```dotenv
APP_PORT=3000
APP_BASE_URL=https://book.example.com
ALLOWED_EMBED_ORIGINS=https://www.example.com
AGENCY_TIMEZONE=Asia/Makassar
OPENROUTER_API_KEY=
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_CONCIERGE_MODEL=
LLM_REASONING_MODEL=
LLM_FALLBACK_MODEL=
LLM_MONTHLY_BUDGET_USD=10
GOOGLE_CREDENTIALS_PATH=/run/secrets/google.json
GOOGLE_MASTER_SPREADSHEET_ID=
GOOGLE_SHEETS_CACHE_TTL_SECONDS=300
GOOGLE_AGENCY_CALENDAR_ID=
GOOGLE_EXCEPTIONS_CALENDAR_ID=
CALENDAR_SYNC_INTERVAL_SECONDS=60
DATABASE_PATH=/app/data/booking.db
BOOKING_HOLD_MINUTES=30
PAYMENT_PROVIDER=manual
PAYMENT_API_KEY=
PAYMENT_WEBHOOK_SECRET=
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=
```

Use provider-specific OAuth configuration as needed. Align hold and invoice deadlines; longer manual-transfer holds must be explicitly configured. Illustrative incremental cost target USD 6–15/month at low volume, excluding payment fees, existing Workspace subscriptions, domain and offsite backups; not a verified quote.

## 12. Implementation sequence
1. Architecture decisions, repository, schemas, API/MCP contracts, workflow state machines, deployment scaffold and acceptance test plan.
2. Google Sheets MCP, validation, cache and setup scripts.
3. Google Calendar MCP, resource mapping and reconciliation.
4. Deterministic availability, pricing, reservations and durable jobs.
5. Structured booking widget, hosted page and all embedding modes.
6. Deposit invoices, payment reconciliation and notifications.
7. OpenRouter concierge and shared session handoff.
8. Operational workflows, admin portal, security, integration tests and deployment verification.

MVP includes conflict detection and escalation; automated substitutions, WhatsApp, advanced analytics and multi-agency SaaS can follow. Keep interfaces extensible without implementing unnecessary infrastructure.

## 13. Mandatory acceptance tests
- Valid Sheets changes propagate; invalid data is rejected without corrupting active snapshot; historic booking terms remain unchanged.
- Tour policies override the agency default. Higher-priority effective pricing rules win. Equal-priority overlaps invalidate the new snapshot, and missing rules block checkout. An unexpired quote retains its quoted price, deposit and terms across a catalogue update.
- Calendar busy events, leave, recurring events, all-day events, working hours, buffers and timezone boundaries affect availability correctly.
- Multi-day tours reserve the same eligible pair and assigned vehicle throughout, including overnight and across month boundaries. Overnight rest outside the roster is allowed, and a missing duty window in a resource's roster makes that resource ineligible.
- Concurrent requests for the last resource pair result in at most one active reservation; shared vehicles cannot be double booked.
- Partial Calendar failures and duplicate retries do not create orphan events or duplicate invoices; unknown availability blocks booking.
- Both provisional events are verified before invoicing and confirmation, and the booking's own events are excluded from overlap detection. An external conflict before invoicing prevents invoice issuance. An external conflict after payment records the deposit and sends the booking to staff review.
- A verified deposit with a payment time exactly at the deadline is timely. Test delayed webhooks during and after expiry, successful reacquisition after expiry, and reassignment to another booking before delayed payment processing. Duplicate webhooks create no duplicate payments, expired assignment cleanup cannot remove replacement events, and payments made after the deadline enter staff review.
- Expiry, cancellation and rescheduling correctly reconcile reservations and calendars; manual calendar conflicts are detected.
- Structured booking works during an OpenRouter outage. Concierge inference is server-side and blocked when rate limits or budgets are exhausted. Concierge tool calls cannot bypass server permissions, price checks or explicit checkout acceptance.
- Generic widget, tour-specific widget, floating concierge, iframe and hosted links work on an independent website; responsive layout, accessibility, origin checks and cross-channel session handoff are tested.
- Admin authentication, scoped booking access, rate limits, secret handling and audit logs are verified.
- Fresh VPS install, upgrade, persistence, backup/restore, failed deployment and rollback are demonstrated.

## 14. Instructions to Codex
Start by inspecting the repository if one exists. Produce architecture, database and Sheets schemas, MCP tool contracts, API specifications, state machines and acceptance plan before implementation. Then implement in the sequence above with tests and runnable mock integrations. Do not claim live integration success without credentials and actual verification. Document setup steps, unresolved decisions and test results. Do not modify the existing agency website; provide integration snippets and a standalone demo host instead.

## 15. Assumptions and open decisions
Private tours, one driver and one guide, single VPS and single agency are assumed. Dedicated resource calendars, SQLite, local MCP adapters and iframe-backed embedding are recommended design choices. Actual Google account permissions, MCP implementation availability, roster rules, vehicle sharing, tour data, currency/tax invoice requirements, payment provider, domain, website platform and branding require confirmation. No live integrations, repository or VPS have been tested by this specification.
