# Verification record

## Local results

| Check | Evidence |
| --- | --- |
| TypeScript, Vite and application test suite | `npm run check` |
| Hosted and cross-origin checkout, concierge handoff, invoice download, mobile layout and admin login | `npm run test:browser` |
| Booking concurrency, deposits, conflicts, rescheduling, reminders and admin role checks | Automated tests under `tests/` |
| SQLite backup, restore to a separate file and schema compatibility | `node --test tests/deployment.test.ts` |
| Release tagging, failed readiness and rollback preserving current data | `bash tests/deploy-flow.sh`, with a simulated Docker CLI |
| Production Compose syntax | `docker compose --env-file .env.example -f docker-compose.yml -f compose.production.yml config --quiet` with `BOOKING_ENV_FILE=.env.example` and a placeholder `GOOGLE_CREDENTIALS_FILE` |
| Invoice layout | Rendered one synthetic invoice to an image and inspected the amounts, contact details and payment instructions |

The browser run used Chrome with third-party cookie phaseout enabled. The fixture site and booking engine ran on separate loopback origins.

## Staging verification pending

The workspace session could validate Docker configuration but was denied access to the Docker engine. The deployment and rollback test exercised shell control flow with a simulated CLI. A real VPS installation, upgrade and rollback still require a Linux Docker host and a GitHub checkout.

Live Google, Stripe, SMTP and OpenRouter credentials were unavailable. On the staging host, configure the integrations using the [setup instructions](../README.md). Verify the spreadsheet refresh and calendar permissions, complete a booking with a Stripe test payment, confirm the deposit invoice and notifications, and verify the two calendar events. Exercise one live cancellation and one failed deployment before release. Keep credentials in host configuration or mounted secrets.
