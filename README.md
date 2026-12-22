# Satkar AI · Satkar HMS

**Platform release (December 2026).** A 15-page dashboard covers:
- Overview, Research Center, Autonomous Discovery, Business Directory, Lead Management
- AI Intelligence, Geographic Coverage, Reports and Analytics, Job Scheduler, Data Sources
- System Monitoring, Activity Logs, Notifications, User Management, Settings

Behind it run per-district offline map research with a background worker (disabled by default), a CRM with manual review, deterministic AI, optional budgeted AI providers, and reports.

- **VPS monitoring** (administrators): host, container and application metrics with history and alerts. A read-only collector plus a restricted Docker metrics service; see [DEPLOYMENT.md § 6a](DEPLOYMENT.md#6a-vps-monitoring).
- **Production deployment:** see [DEPLOYMENT.md](DEPLOYMENT.md).
- **Implementation status and evidence:** see [MASTER_PROGRESS.md](MASTER_PROGRESS.md).
- **Coverage:** limited to districts processed after deployment, as shown under Geographic Coverage. Today that is only the verified Surkhet dataset from Phase 2.2.

See [Phase 2.1 OpenStreetMap setup, costs and approval](OSM.md). Live access is off by default.

Phase 2 adds asynchronous hospitality discovery to the private Satkar HMS workspace. Search Nepal by province, district, municipality or free text. The default sandbox returns synthetic properties only. There is no outbound delivery, live scraping, model execution or automated contact.

## Run with Docker Compose

1. Copy `.env.example` to `.env`. Generate a password with `openssl rand -hex 32` and replace both placeholders. Keep the file private.
2. Set `PUBLIC_SOURCE_HOSTS` to comma-separated exact domains only after confirming that each directory permits importing, storing and using the listings for this purpose. Leave blank to reject all external listing sources. For synthetic testing use only `directory.example`.
3. Run the following in Bash. Choose a password of 12–128 characters. Repeat provisioning with a unique email and role of admin, sales or viewer for each user.

```bash
docker compose up --build -d
docker compose logs api
curl -f http://127.0.0.1:3000/api/health
read -rs -p 'Account password ' password
printf '%s' "$password" | docker compose exec -T api node dist/user.js admin@example.org admin
unset password
```

Open http://127.0.0.1:3000 after health returns ready. The browser keeps the session in memory. Sign out to invalidate it immediately. Reloading requires signing in again. Keep the service private and use a TLS reverse proxy for remote access.

## Upgrade from Phase 1

Back up the existing database and verify the backup before deploying. Keep the existing Compose project name, password and volumes. Run from the repository root.

```bash
docker compose exec -T db pg_dump -U satkar -Fc satkar > satkar-before-discovery.dump
docker compose up -d --build
docker compose logs api
curl -f http://127.0.0.1:3000/api/health
```

Store the dump privately outside the build context. Startup applies [002_discovery.sql](db/002_discovery.sql) once under a migration lock and backfills source references. For a non-Docker installation export DATABASE_URL, REDIS_URL and DISCOVERY_DIR, then run npm run migrate and npm run build before restarting both services. Roll back by restoring the verified backup into a separate database with the previous app version.

## Discover and review

1. Sign in as sales or admin. Open **Autonomous Discovery → On-demand search**, select the sandbox, choose Gandaki Pradesh → Kaski → Pokhara, or enter a custom location. Select categories and click **Search Hotels**. A broad sandbox query uses the first matching municipality for synthetic examples.
2. Watch progress or cancel. Use recent searches to reopen results. Filter by name, city, address, category or verification and inspect source links. Sandbox links use reserved example domains. Only completed jobs permit import.
3. Select individual properties across pages, up to 50, and press **Import reviewed**. This writes to the shared leads database, including for sandbox tests. Use an isolated environment for demonstrations. Disable the sandbox in a real workspace with `UPDATE discovery_providers SET enabled=false WHERE id='sandbox'`.
4. Open **Lead Management → Campaign drafts & consent** for the existing review workflow. An email or SMS destination without recipient-specific authorization remains blocked. Selection and import do not add anyone to a campaign.

## Configure reviewed providers

No commercial service is enabled. An operator must first verify the provider's current terms, business-use and storage rights, attribution, quotas, expiry, retention, and authorization to process each public business field. Record the decision, owner and evidence outside the app. Reject private contacts and unknown permissions at the source. The software cannot determine ownership from a phone number. Use an isolated provider sandbox first. Do not supply credentials until approval.

**Approved exports.** Put a JSON array in providers/<id>.json. Compose mounts this directory read-only. Use a lowercase slug. Each row has this shape, illustrated with fictional data.

```json
[{"name":"Example Lodge","category":"Lodge","province":"Gandaki Pradesh","district":"Kaski","city":"Pokhara","address":"Sample Lane 1","source":"https://directory.example/lodge/1","verification":"unverified","publicBusinessOnly":true}]
```

Use the exact location names from GET /api/discovery/options. Optional fields are email, phone in international +digits format and website over HTTPS. Omit missing values. Verification can also be source-confirmed when supported by evidence. Use only Hotel, Resort, Guesthouse, Homestay or Lodge. Provide canonical individual listing URLs on PUBLIC_SOURCE_HOSTS. Recreate the API after changing its environment.

**Licensed search.** An authorized endpoint or operator-managed gateway must accept a JSON POST of the search filters and return the same array shape. Set DISCOVERY_SEARCH_URL to the exact HTTPS endpoint and DISCOVERY_SEARCH_TOKEN to its bearer credential. Redirects are rejected. Compute the reviewed approval digest with the matching ID and terms URL exported in the shell.

```bash
node -e 'const e=process.env; console.log(require("node:crypto").createHash("sha256").update(JSON.stringify([e.PROVIDER_ID,e.TERMS_URL,new URL(e.DISCOVERY_SEARCH_URL).href])).digest("hex"))'
```

**Registration.** For a file use the SHA-256 hex digest from `sha256sum providers/<id>.json`. For search use the digest above. Insert via a trusted database operator, replacing every placeholder and choosing a quota no greater than the approved limit. File kinds are dataset, directory and website (authorized exports only). Use licensed-search for the HTTPS adapter. No crawling is implemented.

```sql
INSERT INTO discovery_providers(id,kind,terms,approval,valid_until,enabled,daily_limit)
VALUES ('<id>','<kind>','<terms URL>','<digest>','<YYYY-MM-DD>',false,10);
-- Only after confirming the documented review and testing the approved sandbox
UPDATE discovery_providers SET enabled=true WHERE id='<id>';
```

Disable by setting enabled=false. Re-review changed terms and exports, rotate approval and start a fresh search. Existing stored records require separate retention handling. The digest pins content or configuration, it does not verify licenses.

## AI providers (optional)

Everything in AI Intelligence works without an API key. Approved Anthropic, OpenAI-compatible and Gemini providers
can add short narratives. They are tried in priority order with automatic fallback, and the local rule-based text
is used when none succeeds.

Protections:
- Atomic per-provider budget reservation, so concurrent requests cannot overspend.
- Daily and monthly USD, request and token limits.
- Zero-cost mode, on by default.
- Timeouts, bounded retries and circuit breakers.
- Validation of answers.
- Allow-listed, scrubbed prompt data.

The dashboard shows each provider's status (Not Configured, Ready, Rate Limited, Budget Exhausted, Unavailable,
Disabled). It also provides a non-billable connection test, and usage by day and month with actual, calculated and
estimated costs kept apart. See DEPLOYMENT.md §6b before enabling a provider.

## Manual listings under Lead Management → Campaign drafts & consent

1. Open **Import listings** and enter Pokhara. Paste up to 50 rows without headers from a spreadsheet. Each row contains hotel name, street address and the hotel's public HTTPS listing URL separated by tabs. These synthetic rows exercise deduplication.

```text
Lake Example Hotel	Lane 1	https://directory.example/hotels/1
Lake Example Hotel	Lane 1	https://directory.example/hotels/2
```

2. The first row is saved. Failed rows stay in the form. Filter by exact city or clear the filter. Open each source link to check the listing. The app does not verify a listing's accuracy or license.
3. Under **Record**, enter an evidence reference only when recording a real sales permission decision. Avoid personal data in this field. Public visibility never implies permission.
4. Create a draft, choose its channel and check individual hotels. Uncheck to remove. Membership is shared across staff and independent of permission. No selection can send a message.

## Development and verification

Use Node 24, npm, PostgreSQL 18 server tools including pg_config, Redis, Bash and OpenSSL. Run as a non-root user on a development machine with free ports 3001, 33123, 55438 and 56389.

If those ports are in use, override them: `TEST_PG_PORT`, `TEST_REDIS_PORT`, `TEST_WEB_PORT`, `API_PORT`. Then build the web app into a separate directory with the matching API address, for example `NEXT_DIST_DIR=.next-test API_ORIGIN=http://127.0.0.1:3011 npx next build web --webpack`, and export the same `NEXT_DIST_DIR` when running the tests.

```bash
npm ci
npm run build
bash tests/local.sh
docker compose --env-file .env.example config -q
```

The harness also runs the monitoring test (`tests/monitoring.js`: real host metrics from the machine running it, alert thresholds and lifecycle, history and retention). It also runs the AI provider reliability test (`tests/ai.js`: loopback mocks of all three provider APIs, no network and nothing billable), the platform API test (`tests/platform.js`) and the research worker tests (`tests/worker_test.py`, synthetic fixture only).

To check the dashboard end to end, run `GEO_PYTHON=... PLAYWRIGHT_DIR=... bash tests/dashboard.sh`. It needs Chrome and free ports 3001, 33124, 55440 and 56390. It drives all 15 pages and the research → directory → CRM → report flow against the synthetic Manang fixture.

The harness also runs the map loader. Set `GEO_PYTHON` to a Python with `geo/requirements.txt` installed (default `python3`). The harness creates disposable services, applies migrations twice, starts the production web server and tests through its API proxy. Run the harness instead of invoking npm test against a persistent database. For local development export the variables in .env for dedicated local services, run npm run migrate, provision via node dist/user.js with password on stdin, then run npm run api and npm run dev in separate shells.

See [architecture and API](ARCHITECTURE.md), [schema](db/001.sql) and [implementation plan](ROADMAP.md).

## Optional Chrome smoke test

On a development host with Google Chrome, Docker Compose and free loopback port 33221, run the following from the project root. The harness creates a temporary Compose project, tests the synthetic dashboard and removes its test volumes.

```bash
npm install --no-save --package-lock=false playwright-core@1.66.1
bash tests/browser.sh
```

The script builds both images, starts the full stack (including the idle research worker) with `--wait`, runs the browser workflow, then checks a backup and restore round trip with `deploy/backup.sh` and `deploy/restore.sh`. It also checks monitoring under Docker: host values seen from inside the collector container, the project's containers only, the Docker metrics service's restrictions and isolation, and container-stopped and unexpected-restart alerts.
