# Core booking implementation

This milestone covers catalogue validation, deterministic availability and pricing, checkout, calendar hold synchronization, deposit recording and expiry. The local application uses synthetic Sheets and Calendar adapters. The HTTP contract is independent of the transport used by the eventual Google adapters.

## Data and integration contracts

The Sheets contract in the project specification maps to `Catalogue` in `src/contracts.ts`. Agency timezone and currency are shared defaults. Reference IDs are unique within their type. Tours supply local departure times, duration and buffers. Itinerary rows and driver/guide duty windows resolve through the itinerary ID. Day offsets begin at zero in the normalized data. A roster is a set of local weekday windows. Normalize overnight duty and roster windows into separate days. A price rule applies on inclusive local effective dates. Amounts are integer minor units and percentage deposits use basis points with half-up rounding.

Publish a complete validated catalogue at once. A rejected refresh retains the previous revision and its original freshness timestamp. Catalogue freshness and eligibility are checked again on acceptance. A quote keeps its original financial terms and itinerary.

| Adapter operation | Contract |
| --- | --- |
| Sheets `load_catalogue` | Return a complete candidate snapshot, or fail the refresh |
| Calendar `list_engagements` | Return each overlapping busy event with its ID and interval for one resource, or fail if the result is incomplete |
| Calendar `create_provisional_engagement` | Create or verify a busy event at the supplied stable ID. Reject an existing event with a different interval |
| Calendar `confirm_engagement` | Enrich the supplied event in place. Fail if the event is missing |
| Calendar `cancel_engagement` | Remove the supplied event. An already absent event counts as success |

Event list operations must expand recurring events, normalize all-day events in the calendar timezone and expose errors before the application treats a resource as free. Live Google adapters and MCP transport will implement these contracts in a subsequent milestone.

## Public API

All timestamps in transit use UTC ISO 8601. The search date range is inclusive and uses local calendar dates. Customer objects exclude assignment details.

| Route | Request and result |
| --- | --- |
| GET /health | Process health |
| GET /api/v1/tours | Active public tour list, timezone and currency |
| POST /api/v1/availability/search | `tour_id`, `date_from`, `date_to`, `guest_count`, `guide_language`. Returns dates and eligible departure instants |
| POST /api/v1/quotes | `tour_id`, `departure`, `guest_count`, `guide_language`. Returns a scoped quote token, expiry and snapshotted terms |
| POST /api/v1/bookings | Quote bearer token, `accepted: true` and customer name, email and mobile number with country code. Returns a booking ID, status and scoped booking token. Each quote can be accepted once. A retry within the quote lifetime returns the same booking and token |
| GET /api/v1/bookings/{id} | Booking bearer token. Returns status, deposit state, invoice reference and deadline when issued |
| POST /api/v1/mock/payments | Local mock operator bearer token. Accepts a payment ID, invoice reference, amount, currency and verified receipt timestamp |

Invalid input returns 400, invalid credentials 401, missing records 404, unavailable or expired selections 409 and incomplete integration data 503.

## SQLite and workflow

The executable schema lives in `src/schema.sql`. Store quotes and booking snapshots separately from current reference data. A booking references one quote and multiple assignment generations. A generation holds the driver, guide and assigned vehicle for a UTC half-open interval. Event IDs belong to one generation. Jobs, payments, invoice numbering and access references are durable.

| From | Trigger | To |
| --- | --- | --- |
| Accepted quote | Atomically acquire all resources and queue calendar work | HOLD_PENDING_SYNC |
| HOLD_PENDING_SYNC | Both events and absence of conflicts verified, deposit invoice record created | AWAITING_DEPOSIT |
| HOLD_PENDING_SYNC | Pre-invoice conflict or terminal sync failure | EXCEPTION, release assignment and queue cleanup |
| AWAITING_DEPOSIT | Deadline reached with no timely deposit recorded | EXPIRED, release assignment and queue cleanup |
| AWAITING_DEPOSIT | Timely deposit recorded, final verification succeeds | CONFIRMED |
| EXPIRED | Timely deposit recorded, old events reconciled and original assignment reacquired | HOLD_PENDING_SYNC, retaining invoice and payment |
| Awaiting deposit or expired | Late deposit, failed recovery or conflicting final check | EXCEPTION |

Keep deposit and calendar status separate from booking status. Jobs are idempotent and replayable after a process restart. Payment recording and expiry serialize through SQLite. A paid exception retains its active assignment for staff review where one exists. External Calendar edits can still occur after the final read. The production reconciliation loop must report that residual race.

## Acceptance plan

- Verify that a rejected snapshot preserves the previous revision, pricing priority is deterministic and quote terms survive a refresh.
- Search an overnight tour across a month boundary. Verify separate duty windows, overnight reservation and roster rejection when a required day is missing.
- Race two quotes for the last eligible assignment, including the shared vehicle check. Verify single acceptance and replay for each quote.
- Simulate partial calendar creation and conflicts before invoicing and after payment. Verify no invoice is issued against a conflicted or partially synchronized hold.
- Replay verified payments at the deadline, after the deadline, and after expiry with and without successful reacquisition. Verify old calendar cleanup leaves the new generation intact.
- Exercise the HTTP API from catalogue through confirmation and verify bearer scopes.

Later milestones cover live integrations, PDF rendering, provider webhooks, authenticated operations, rescheduling and cancellation, embeds, concierge and VPS deployment verification.
