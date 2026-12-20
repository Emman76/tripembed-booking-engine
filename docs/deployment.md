# Deploy to a Linux VPS

The production Compose override runs the API and Caddy. Set the domain's DNS record to the VPS and allow ports 80 and 443. If the VPS already has a reverse proxy, export `DEPLOY_APP_ONLY=1` in the shell for both deployment and rollback to start only the app service and route the proxy to its loopback port. Set `BOOKING_PRODUCTION_HOST_PORT` for each agency when hosting several instances behind that proxy. The default is 3000.

1. Clone the approved GitHub repository and check out the deployment branch.
2. Copy `.env.example` to `.env`. Set the production domain, allowed website origins, admin identity, SMTP and payment settings.
3. Configure Google in the back office or use the existing mounted service-account file. For file-based setup, keep the file outside the checkout and grant read access to container UID 1000. When running Compose directly, include `docker-compose.google.yml` for file-based setup. Give the service identity access to the intended spreadsheet and calendars. Run the admin connectivity check before taking a booking.
4. Install Docker Compose 2.24.4 or newer, Git and `flock`. Run `bash deploy.sh`. Use `DEPLOY_BRANCH` if the approved branch is different from `main`.
5. Check `/health` and `/ready` through the production HTTPS origin. Exercise a full booking in a test Google project and payment account before accepting live customer payments.

## Upgrades and recovery

The deploy script serializes runs and requires a clean checkout. It fetches and fast-forwards only, creates a consistent SQLite backup before replacing the app, tags the image by commit, and waits for readiness before recording the release. If readiness fails, the release marker stays on the last successful deployment. After reviewing the failure, run `bash deploy.sh --rollback <full-commit-sha>` to use a previously built image. The rollback checks the live database schema before replacing the container and keeps the existing booking data.

Use `BOOKING_BACKUP_DIR` to choose the host backup directory. Set both `BOOKING_BACKUP_GPG_RECIPIENT` and `BOOKING_BACKUP_REMOTE` for encrypted offsite copies using GPG and rclone. Protect the local unencrypted copy with host permissions and retention rules. Exercise recovery into a fresh isolated database with `node scripts/restore.ts SNAPSHOT NEW_DATABASE`. The script verifies integrity and refuses to overwrite an existing target.

The storefront shell is served by the same deployment. The agency site needs only the published [embedding instructions](embedding.md).

## Isolated deployment drill

On a Linux staging host with Docker Compose, Git, Bash, GNU tar, flock and curl, run `bash tests/deploy-docker.sh` from the checkout in a clean shell without production environment variables. Set `DRILL_PORT` to an unused port if 39157 is taken. This uses a temporary local Git origin, a separate Compose project and loopback HTTP. It skips Caddy, public DNS, TLS and external integrations. It does not test access to the real Git remote.

The drill checks the running image and release marker after installation and upgrade, checks for a backup, forces a failed readiness check and rolls back to the first image. Two synthetic database rows must survive. On exit it removes its containers and volumes. The printed temporary directory retains the repositories, failure log and synthetic backups for inspection. Drill images remain tagged by their temporary commit IDs.
