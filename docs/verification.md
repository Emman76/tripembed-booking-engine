# Verification record

## Local results

| Check | Evidence |
| --- | --- |
| TypeScript, Vite and application test suite | npm run check (45 tests passed on 19 December 2026) |
| Hosted and cross-origin checkout, concierge handoff, invoice download, mobile layout and admin login | npm run test:browser |
| Booking concurrency, deposits, conflicts, rescheduling, reminders and admin role checks | Automated tests under tests/ |
| SQLite backup, restore to a separate file and schema compatibility | node --test tests/deployment.test.ts |
| Release tagging, failed readiness and rollback preserving current data | bash tests/deploy-flow.sh, with a simulated Docker CLI |
| Production Compose syntax | docker compose --env-file .env.example -f docker-compose.yml -f compose.production.yml config --quiet with BOOKING_ENV_FILE=.env.example and a placeholder GOOGLE_CREDENTIALS_FILE |
| Invoice layout | Rendered one synthetic invoice to an image and inspected the amounts, contact details and payment instructions |

The browser run used Chrome with third-party cookie phaseout enabled. The fixture site and booking engine ran on separate loopback origins.

## Live planner check on 19 December 2026

The Chrome suite passed with the local DeerFlow gateway and synthetic catalogue, calendar and customer data. The mobile Bali to Lombok itinerary showed the available Rice Terrace Walk, linked ferry and hotel suggestions, and gaps including unconfirmed sailing dates. The availability link preserved February 2030 and three travelers. No production booking was made. The test checks source link rendering, not the accuracy of external listings.

The separate checkout was https://github.com/bytedance/deer-flow.git at 7e7f0410797693cf882594555ba414e0361d4c6f. The local port override is saved in [compose.tripembed-local.yaml](compose.tripembed-local.yaml). Keep provider credentials and gateway configuration local. With the configured gateway running, use PowerShell for an opt-in run that may incur provider charges.

~~~powershell
npm run build
$env:TEST_LIVE_DEERFLOW_URL = 'http://127.0.0.1:2026'
try { npm run test:browser } finally { Remove-Item Env:TEST_LIVE_DEERFLOW_URL }
~~~

## Production status

- Email and calendar are working in production, confirmed by the project owner on 19 December 2026.
- Stripe is deferred until client demand is confirmed.
- Isolated installation, upgrade and rollback passed on the Linux VPS on 20 December 2026. The production release was unchanged.

## Docker Desktop rehearsal on 19 December 2026

The isolated app-only drill in tests/deploy-docker.sh passed on Docker Desktop with Linux containers and Compose 2.40.3. Git Bash lacked flock, so this run skipped lock enforcement. The first and second releases passed health and readiness, and the upgrade copied a SQLite backup. The intentionally unhealthy third release left the second release marker intact. Rolling back to the first image passed both endpoints and retained both test rows. The drill removed its containers, volume and network.

## Linux VPS drill on 20 December 2026

The operator supplied the successful output for Compose project `drill179772577319124` on Docker Compose 5.8.1. The app-only drill installed a baseline, upgraded it, checked for a backup file and confirmed that failed readiness left the successful release marker intact. Rollback to the temporary baseline image `7d464763b81db1f7f4c080502a36ea1e306c3d35` passed health and readiness checks and retained both synthetic database rows.

The drill removed its container, volume and network. Production container IDs and start times were unchanged and the app was ready at the final check. The drill used loopback HTTP and a temporary Git origin. It did not exercise public TLS, the production Git remote or restoration from the backup file.
