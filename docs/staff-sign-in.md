# Back-office sign-in with Google Workspace

Staff sign in with their work account. The app authorizes only the configured Workspace domain and listed staff emails. The first successful login binds each email to its Google account ID. The app uses its existing administrator, operator and observer roles.

## Prepare Workspace

1. Enforce 2-Step Verification for everyone on the staff allowlist. Allow authenticator app codes and passkeys as appropriate to agency policy. Configure account recovery and enrol a second administrator before cutover.
2. In Google Cloud, configure an internal OAuth application and create a **Web application** OAuth client.
3. Register the exact redirect URI for the environment. For the local Compose setup, use `http://localhost:3050/admin/callback` and open the app at that same localhost origin. For staging or production, use `https://your-booking-host/admin/callback`.

Google applies the password, authenticator and passkey policies. The booking app verifies the returned Workspace identity and authorizes its local role. Consult [Workspace 2-Step Verification](https://knowledge.workspace.google.com/admin/security/deploy-2-step-verification) and [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect).

## Enable it in Docker

Add these settings to the deployment's ignored `.env` file. Keep the client secret in local deployment configuration.

```dotenv
APP_BASE_URL=http://localhost:3050
ADMIN_AUTH_MODE=google
ADMIN_GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
ADMIN_GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_DOMAIN=example.com
ADMIN_GOOGLE_STAFF_JSON='[{"email":"owner@example.com","role":"admin"},{"email":"operations@example.com","role":"operator"}]'
```

For the local container run `docker compose up -d --build app`. Open `/admin` on the configured origin, select **Sign in with Google Workspace**, and verify the staff roles and sign-out. In Workspace mode the app rejects old admin tokens even if their configuration is still present. Remove the legacy token variables once both administrators have verified access.

Use `observer` for read-only access. To revoke an app role or remove a staff account, update the allowlist and recreate the app. Workspace handles staff credential recovery. If an email address is reassigned to another Google account, the app denies the new account because the account ID differs. Prefer a new address for the new staff member.
