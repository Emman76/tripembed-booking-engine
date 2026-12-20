# Travel Booking Engine

This milestone provides a locally runnable booking API with a synthetic tour catalogue, a synthetic calendar and a mock payment endpoint. The database and mock calendar persist under `data/`. See [the core implementation contracts](docs/core-booking.md) and [the project specification](travel-booking-engine-codex.md).

## Run locally

Use Node.js 24.5 or later in the 24.x line.

```sh
npm ci
npm run check
npm start
```

The API listens on `http://127.0.0.1:3050`. Start with `GET /api/v1/tours`, then search future local dates with `POST /api/v1/availability/search`. Sample tours are `T001` and `T002`, with guide languages `English` and `Indonesian`. Submit a returned UTC departure to `POST /api/v1/quotes`, then accept it through `POST /api/v1/bookings` with the quote bearer token and `{"accepted":true,"customer":{"name":"Sample Guest","email":"guest@example.test","mobile":"+12025550143"}}`. Use international format for the mobile number. Poll the booking using the returned booking bearer token. The worker issues the deposit invoice after calendar verification.

To exercise payment, set `MOCK_OPERATOR_TOKEN` to a random token of at least 24 bearer-safe characters before starting the API. Use that token for `POST /api/v1/mock/payments` with the issued invoice ID, exact amount and currency, a unique payment ID and a UTC receipt timestamp. The endpoint is disabled when the variable is unset.

`docker compose up --build` builds and starts the same mock service with a persistent volume at `http://127.0.0.1:3050`. Open `/book` for the hosted booking interface or `/concierge` for the companion widget. The mock service is for local development.

## Agency integrations

- For individual sign-in with Workspace passwords, authenticator codes and passkeys, follow [Back-office sign-in with Google Workspace](docs/staff-sign-in.md).
- Set `ADMIN_ACCESS_TOKEN` to a random bearer-safe value of at least 32 characters, then open `/admin`. Google checks and reconciliation are protected by this token. Set `ADMIN_ACTOR` to the identity to record in the audit log.
- For individual staff accounts, set `ADMIN_IDENTITIES_JSON` to an array of `{ "actor", "token", "role" }` objects with separate random tokens. Observers can view the console, operators can run booking and integration actions, and admins can approve and record refunds.
- Administrators can open **Booking site appearance** in `/admin` to set the default website language, page and card backgrounds, text and button colours, body and heading fonts, and a booking heading for each language. Leave a heading blank to use its built-in translation.
- Visitors can switch the booking site among English, Bahasa Indonesia, Simplified Chinese, Traditional Chinese, Korean, Japanese, Thai, Vietnamese, French, German, Spanish and Arabic. Guide language still controls which guides are eligible.
- Optional translated catalogue columns use the language code as a suffix. For Korean add `name_ko` and `description_ko` on `Tours`, and `terms_ko` on `Policies`. The Chinese suffixes are `zh_hans` and `zh_hant`. Blank or absent translations use the agency's original wording. The deposit PDF and customer email templates use their own language.
- For the live Google adapter, set `GOOGLE_CREDENTIALS_PATH` to a read-only service-account JSON file and `GOOGLE_MASTER_SPREADSHEET_ID` to a test or agency spreadsheet. Enable the Sheets and Calendar APIs on its project. Grant the service identity read access to Sheets and event write access to each configured resource calendar. The engine uses a separate database for Google mode and disables mock payments there.
- Run `node scripts/setup-google-sheets.ts` to preview tab headers and synthetic rows. With a setup identity that has write access, pass `--apply` to seed the configured blank test spreadsheet. The script refuses to replace populated catalogue tabs. Store pricing dates and departure lists as text, amounts and duration fields as integer numbers, and flags as booleans. Replace sample calendar IDs with IDs of dedicated test calendars, then run `node scripts/check-calendars.ts` or check them in `/admin`. Use `/ready` to verify a fresh catalogue.
- Set each guide's supported languages in the `Guides.languages` column as comma-separated text, such as `English, Indonesian`. The booking dropdown lists languages from active guides with the tour's region, required skills and a roster. Availability requires a guide who speaks the selected language and is free for the full assignment.
- Add an optional `unavailable` header to both `Drivers` and `Guides`. Format the column as **Plain text** before entering dates. Use `2030-01-31` for one day or `2030-02-05..2030-02-09` for a range. Separate multiple entries with commas, semicolons or line breaks. Dates are inclusive and use the agency timezone. A blank cell adds no restrictions.
- In the back office, use **Refresh catalogue** to apply changes immediately. Unavailable dates block new assignments that touch those dates, including prep, travel and overnight time. Review existing confirmed bookings separately if a team member goes on leave.
- Put each team member’s address in `Drivers.email` or `Guides.email`. To send invitations, grant the service account domain-wide delegation for the `calendar.events` and `calendar.events.freebusy` scopes and set `GOOGLE_CALENDAR_DELEGATE_EMAIL` to a Workspace scheduling account with write access to the booking calendars. Use separate booking calendars so each driver and guide is a guest. Confirmed bookings request invitations from Google, and cancellations request guest updates. Replace sample addresses with test recipients before checking in staging. [Google delegation setup](https://developers.google.com/identity/protocols/oauth2/service-account#delegatingauthority)
- The scoped `GET /api/v1/bookings/{id}/invoice` endpoint returns the numbered PDF after the hold syncs. Set `AGENCY_LEGAL_NAME`, `AGENCY_BILLING_DETAILS` and `BANK_TRANSFER_INSTRUCTIONS` for your agency. In the back office, record a manual deposit using the invoice number printed on the PDF (such as `DEP-000001`) and the verified bank receipt time.
- Stripe mode requires `PAYMENT_PROVIDER=stripe`, `PAYMENT_API_KEY`, `PAYMENT_WEBHOOK_SECRET` and an HTTPS `APP_BASE_URL`. Configure the Stripe endpoint to send `payment_intent.succeeded` to `/api/v1/webhooks/stripe`. The hosted route needs at least 30 minutes remaining, so set a longer hold in Sheets for Stripe. Use a Stripe test account and test calendars before going live.
- The deposit invoice is automatically emailed as a PDF after issuance when SMTP is enabled. In `/admin`, open **Connection settings → Outgoing mail (SMTP)**, enter your provider’s hostname, port, encryption, login and sender address, then choose **Check and save SMTP**. The verified settings apply without a restart. Use **Incoming mail (IMAP)** to save and verify mailbox access. TripEmbed does not currently process incoming messages. Admin settings override environment-based SMTP configuration. Keep `APP_BASE_URL` set to the public booking origin and set `AGENCY_OPERATIONS_EMAIL` for booking exception notifications.
- The concierge uses server-side OpenRouter when `OPENROUTER_API_KEY` and `LLM_CONCIERGE_MODEL` are set. Configure `LLM_MAX_REQUEST_COST_USD` using a conservative cost ceiling for all configured models and `LLM_MONTHLY_BUDGET_USD` for the monthly limit.

### Connect an agency Google account

The platform operator configures a Google Cloud OAuth web client once. Enable the Sheets and Calendar APIs, then register the exact redirect URI `<APP_BASE_URL>/admin/google-connection/callback`. For the default local origin it is `http://127.0.0.1:3050/admin/google-connection/callback`. Set `GOOGLE_BOOKING_CLIENT_ID` and `GOOGLE_BOOKING_CLIENT_SECRET` in the app environment. Add the agency account as a test user for a trial. Google OAuth apps left in external Testing mode issue refresh tokens that expire after seven days for these scopes. Set up the consent screen for production before onboarding agencies. [Google OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server) · [Refresh token lifetime](https://developers.google.com/identity/protocols/oauth2#expiration)

1. As an agency administrator, open **Connection settings** at `/admin`, paste the Google Sheet URL and click **Connect Google account**. Use a Google account that can read the reference spreadsheet and owns the booking calendar. Leave the calendar ID blank to use its primary calendar.
2. Add email addresses for every active driver and guide. The single-calendar connection accepts the same spreadsheet template with blank or absent `calendar_id` columns on those tabs. Use `unavailable` dates to block personal commitments. The booking system tracks conflicts separately for each staff member and vehicle, so independent tours can overlap.
3. The verified connection activates immediately and publishes its catalogue. Use **Refresh catalogue** to load later edits and **Check calendar access** to verify the calendar. Existing mock bookings remain available as archived test bookings. A booking awaiting its deposit has a private provisional event with the package, itinerary, pickup, customer contact information and assigned staff. After deposit confirmation, TripEmbed confirms the same event and invites both staff members. Rescheduling replaces the original invitation. Cancellation removes the event and sends cancellation notices.

### Service-account alternative and OpenRouter settings

1. Create a Google Cloud service account with the Sheets and Calendar APIs enabled on its project. Share the catalogue sheet with the service-account email as a **Viewer**. Create a dedicated booking calendar for each driver and guide and put its Calendar ID in the corresponding sheet row.
2. For availability checks and booking events on shared calendars, give the service account permission to make changes to the calendars. To send guests invitations, use a Google Workspace scheduling user instead. A Workspace super admin must authorize the service account for `https://www.googleapis.com/auth/calendar.events` and `https://www.googleapis.com/auth/calendar.events.freebusy`. Give the scheduling user permission to make changes to the booking calendars.
3. As an administrator, open **Connection settings** at `/admin`. In **Google Sheets and Calendar**, enter the spreadsheet ID and upload the credential JSON. Enter the Workspace scheduling email in the form if you use invitations. **Check and save Google connection** verifies that the Sheet can be read and that active staff calendars allow writes. Restart the app with `docker compose restart app`, then use **Refresh catalogue** and **Check calendar access** in the back office. Google mode uses its own booking database. A running agency instance can rotate credentials for its spreadsheet. Use a separate agency instance for a different spreadsheet.
4. In **OpenRouter concierge**, enter the API key, model ID and budget limits. Toggle **Enable the concierge on the booking site** and save. This applies immediately to future visits and new chat requests. A blank replacement key field keeps the saved key.
5. Existing environment-based connections are read until superseded by back-office settings. Keep the original env and mounted-file settings until you have saved and verified the replacements. The two encrypted-configuration files, `integration-settings.enc` and `integration-settings.key`, live in the app's persistent data volume. Preserve both in protected backups when moving an agency to a new host.

### Run separate agency instances

Use a distinct Compose project, port and admin credentials for each agency. For example, create an agency-specific env file containing `BOOKING_HOST_PORT=3011` and the agency's admin credentials, then run `docker compose --env-file C:/private/agency-two.env -p agency-two up -d --build app`. Open that instance's back office and set its connections there. Each Compose project has its own database and settings volume. Use separate hostnames for multiple agencies in production and configure the matching `APP_BASE_URL` and staff sign-in callback for each one.

### Invoice settings

Sign in as an administrator at `/admin` and open **Invoice settings**.

- Use the tour currency or choose a different invoice currency. Enter the value of one unit of tour currency in the selected currency. For example, if one IDR buys 0.000062 USD, enter `0.000062`. The rate is maintained by the agency. The customer sees the converted tour total and deposit before booking, and pays the deposit in that currency.
- Add a PNG or JPEG logo up to 256 KB. Use **Up** and **Down** to arrange the sections and the checkboxes to control which optional sections appear.
- Open a row's chevron to edit the header, footer, issuer, payment instructions or tax details. Additional invoice terms appear alongside the terms accepted at booking. In **Taxes**, set the tax name and the percentage already included in tour prices, then check the row to show the breakdown.
- Use **Download preview** to check the layout with sample booking details, then **Save invoice settings**. New quotes use the saved currency, rate and tax percentage. The layout and logo are saved with each invoice when it is issued.

See [embedding](docs/embedding.md) and [Linux deployment](docs/deployment.md). Browser checks can run with `npm run test:browser` after building. The test defaults to installed Chrome. Set `BOOKING_BROWSER_CHANNEL=chromium` if using Playwright's Chromium build.

## Travel planner

Deploy a private [DeerFlow 2.0 gateway](https://github.com/bytedance/deer-flow/tree/v2.0.0) with a model and the `web_search` and `web_fetch` tools from its [example configuration](https://github.com/bytedance/deer-flow/blob/v2.0.0/config.example.yaml). Use a dedicated planner deployment with only the web tools configured, memory disabled, and no access to TripEmbed credentials, volumes, or operational tools. Keep access to the gateway private to the TripEmbed backend.

1. Set `DEERFLOW_BASE_URL` to the gateway root (for example, `http://127.0.0.1:2026` for two locally running processes). For containers, use a gateway hostname reachable from the app container. On DeerFlow 2.0.0, set `DEERFLOW_USERNAME` (email) and `DEERFLOW_PASSWORD` to a dedicated non-admin DeerFlow account. Use `DEERFLOW_API_TOKEN` instead for a gateway or private proxy that supports bearer authentication.
2. Start TripEmbed with the connection variables. In **Admin → Connection settings → Travel planner**, enable the planner and save. The switch starts off per agency and changes take effect immediately.
3. Open **Plan a trip** from `/book` or visit `/plan`. Enter an origin, up to five ordered destinations, dates, and party size. Recommendations link to their public sources. TripEmbed checks eligible catalogue tours and opens its usual booking flow with the itinerary date and party size. Check external availability and fares with the provider.
