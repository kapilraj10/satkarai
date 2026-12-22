# Architecture (Phase 2.1 base, extended by the platform release)

One Satkar HMS team shares one database. All roles see the same hotels and campaigns. This design does not isolate tenants.

## Components and data flow

- The Next.js App Router renders the workspace in web/app. Same-origin /api requests pass through the Next rewrite to NestJS. Docker sets API_ORIGIN at build time. Only the web service publishes a loopback port.
- The NestJS application in api/main.ts combines a controller and transactional storage service. Security helpers live in api/security.ts, offline provisioning in api/user.ts and listing validation in api/sources.ts. Logical domains share one process and pool.
- PostgreSQL is authoritative. api/migrate.ts serializes ordered SQL migrations with an advisory lock and records applied filenames. Add migrations in new numbered files. Back up before schema changes.
- Redis counts login attempts over 15 minutes per email (8) and peer IP (80). Behind Next the IP quota can be shared across users. BullMQ runs a single discovery worker inside the API process. Readiness checks PostgreSQL and the queue. There is no delivery worker.

## Records and invariants

| Relation | Responsibility |
| --- | --- |
| users, sessions | Unique normalized staff email, salted scrypt password, role and active flag. Store SHA-256 digests of random 256-bit bearer tokens. Check active status, role and eight-hour expiry on each authenticated request. |
| leads | UUID, hotel, address, city, source URL, stage and import time. Normalize Unicode and whitespace, then enforce case-insensitive uniqueness on name, city and address. Also enforce unique canonical URL after stripping fragments and UTM parameters. |
| campaigns, campaign_leads | Draft or archived, one channel per campaign. Composite key prevents duplicate membership. Lock draft while changing membership. |
| consent_events | Ordered sales decisions by hotel and channel with staff ID, time and evidence reference. Latest event ID wins. Absence means unknown. |
| audit | Actor, action, target and timestamp in the same transaction as successful writes. CLI provisioning identifies the created account. Database triggers reject updates, deletes and truncation of both histories. Privileged database owners can override triggers. |

Imports are independent per row. Duplicate rejection preserves the first source and all existing decisions. Misspellings can escape matching. Directory entries sharing one URL require individual permalinks. Manual imports do not fetch URLs. The host list limits accepted references and cannot establish reuse rights or prove provenance.

## JSON API

Use the /api prefix and Authorization Bearer token after login. Readers include viewer, sales and admin. Writers include sales and admin. Phase 1 lists return the latest 100 rows. Errors include 400 for invalid data or duplicates, 401 for invalid sessions, 403 for insufficient access and 429 for login throttling.

| Method and path | Access | Input or result |
| --- | --- | --- |
| GET /health | Public | Database and queue readiness |
| POST /login | Public | email, password → token, role |
| POST /logout | Reader | Invalidate current session |
| GET /leads?city=Pokhara | Reader | Optional exact city, case insensitive. Returns email and sms permission states |
| POST /leads | Writer | name, city, address, source |
| PATCH /leads/:id | Writer | stage from new, qualified, won, lost |
| GET /leads/:id/consent | Reader | Decision history |
| POST /leads/:id/consent | Writer | channel email or sms, decision granted or revoked, evidence |
| GET /campaigns | Reader | Campaigns with member IDs |
| POST /campaigns | Writer | name, channel email or sms |
| POST /campaigns/:id/leads or /campaigns/:id/remove | Writer | leadId |
| POST /campaigns/:id/archive | Writer | Freeze membership |
| GET /audit | Admin | Recent actions |

## 8 GB VPS

Compose caps PostgreSQL at 2 GiB, Redis at 512 MiB and each Node process at 768 MiB. The 4 GiB total leaves room for the OS, proxy, maintenance and filesystem cache. These are initial limits, without load measurements. PostgreSQL uses 384 MiB shared buffers, 4 MiB work memory and 40 connections. The application pool uses eight. Redis reserves headroom above its 192 MiB data cap and disables eviction. Build with one Next worker, preferably off-host.

Before production, separate the database migration owner from the runtime role, restrict infrastructure access, rotate secrets, monitor memory, Redis capacity, disk space and health failures, and verify encrypted off-host database backups by restoring to an isolated instance. Revoke restored sessions before reopening access.

## Discovery path

The dashboard in web/app/discovery.js calls the existing authenticated controller. api/discovery.ts owns queue lifecycle, persisted state and transactional import. api/providers.ts owns source validation, category and geographic matching and provider adapters. The browser never passes an endpoint, token or local file path.

| Method under /api | Access | Contract |
| --- | --- | --- |
| GET /discovery/options | Reader | Location triples and enabled providers |
| POST /discovery | Writer | provider, categories array and either custom text or province with optional district and municipality |
| GET /discovery | Reader | Latest 25 jobs for this workspace |
| GET /discovery/:id | Reader | State, progress, attempts and sanitized failure |
| POST /discovery/:id/cancel | Creator with write access or admin | Mark active work cancelled |
| GET /discovery/:id/results | Reader | q, category, verification and one-based page. Ten rows per page with total on nonempty pages |
| POST /discovery/:id/import | Writer | ids array of 1–50 explicitly reviewed results from one completed job |

The worker reads only a UUID from Redis. PostgreSQL stores the job, provider approval version, filters and actor. Job creation, cancellation and import use the existing transactional audit helper. Daily submission quotas and a ten-job pending limit are serialized. Licensed requests also reserve a provider_usage unit per attempt using the database day. Quota is consumed even on cancellation or failure.

BullMQ limits starts to two per second with concurrency one, three attempts and exponential backoff from 500 ms. The queue keeps the last 100 successful and 100 failed jobs. The API heap target is 384 MiB inside the existing 768 MiB container. HTTPS requests time out at eight seconds. Input is bounded to 2 MB and 2,000 rows, with up to 500 unique properties staged per search. The worker checks state and provider authorization while saving five results at a time. Cancellation prevents subsequent batch writes and import. An already running request can finish. PostgreSQL state is authoritative. A crash between committing a job and enqueuing it may leave a queued row. Inspect queue state and cancel or resubmit stale jobs. PostgreSQL history needs an operator-managed retention schedule.

### Identity and contact boundaries

Normalized exact name, city and address identify a branch. A second address creates a separate lead. Within one search the first matching record supplies fields and later duplicate records supply additional source URLs. A source cannot link to two leads. Ambiguous district matches fail for review. Exact matching can miss spelling changes. Older lead values are preserved when filling missing metadata. Imported destinations live in business_contacts with a source reference. An absent email or number stays absent. Provider verification is a source assertion and does not establish permission.

No discovery route writes campaign membership or consent. Future authorization must key evidence to the exact business_contacts destination, channel, purpose and validity, check suppression and opt-outs, and require manual recipient selection and approval. Historical hotel-level grants cannot satisfy that check. Every discovered destination remains blocked.

### Geographic data

The location seed adapts English names from [Abin Rimal's MIT-licensed dataset](https://github.com/abinrimal/nepal-administrative-divisions-json/tree/cbecbeae1c29cd0fd93e5f44a850a1a7538e07e7) under [the included license](db/NEPAL-LICENSE). A repeated Chatrakot entry was removed and [Dhurkot, Gulmi](https://dhurkotmun.gov.np/contact-us/) added. The local list is a reference snapshot. Custom text matches address, city or district substrings. The sandbox generates examples for any supplied area.


## OpenStreetMap

The [OSM adapter](api/osm.ts) runs inside the existing worker. The endpoint must match the operator approval and the startup environment. A second check before the request validates scope and approval. The licensed adapter and OSM share the bounded JSON reader. Search results retain canonical OSM links and pass through the same staging and reviewed import transaction. See [operational limits and attribution](OSM.md).

## Platform release additions

- **Per-district datasets.** `geo_district_active` maps each district to its active `geo_versions` hash. Discovery jobs pin the version at submission. `geo_crosswalk` (generated from `geo/nepal-crosswalk.tsv`) maps 732 of 753 municipalities to OSM relations. `review` rows block a district until an admin approves them.
- **Research queue.** `research_jobs` is worked by `geo/worker.py` (compose service `worker`):
  - One job at a time, claimed with `FOR UPDATE SKIP LOCKED`, at most one open job per district.
  - Priority order, exponential backoff, pause and cancel through `control`.
  - Heartbeat recovery after a restart.
  - Disk and memory checks before each job; the child process is stopped above the memory limit.
  - Disabled until the `research.enabled` setting is switched on.
- **Settings.** The `settings` table holds whitelisted keys, changed through `PATCH /api/settings` (admin, audited).
- **Platform API** (`api/platform.ts`):
  - Areas: `overview`, `coverage`, `research/*`, `locations`, `settings`, `directory`, `crm/*`, `ai/*`, `sources`, `system`, `activity`, `notifications`, `users`, `reports`.
  - Reads need a session. Writes need the sales or admin role, and admin pages need the admin role.
  - Every write goes through `Storage.mutate`, which records it in the append-only audit log.
- **AI** (`api/ai.ts`):
  - The deterministic score, summary and opportunity analysis are always available.
  - Optional providers (OpenAI-compatible, Anthropic through the official SDK, Gemini) store their keys AES-256-GCM-encrypted under `APP_SECRET`.
  - Base URLs must be HTTPS and must not point at private or local hosts.
  - Daily and monthly budgets and a daily request limit are checked before any request, and every call is recorded in `ai_usage`.
- **Reports** (`api/reports.ts`): six kinds, stored in `report_runs`. The scheduler holds advisory lock 71824. Delivery is recorded as `disabled` or `not-implemented`; no email is sent.
- **Monitoring** (`api/monitor.ts`): a value that cannot be measured is returned as `null` and shown as "Unavailable", never as 0.
- **Web security.**
  - The dashboard sets CSP, `X-Frame-Options: DENY`, nosniff, no-referrer and a permissions policy.
  - The API sets `Cache-Control: no-store` and enforces a request budget per session or IP.
  - CSV exports escape cells that would start a spreadsheet formula.
- **VPS monitoring.**
  - **`monitor`** (`api/collector.ts`) samples into `monitor_samples` and `monitor_rollups`, evaluates `monitor_alert_rules` into `monitor_alerts` and notifications, and holds advisory lock 71825. It reads only `/proc`, `/etc/hostname` and `/etc/os-release`, mounted read-only.
  - **`docker-metrics`** (`api/dockermetrics.ts`) is the only process with the Docker socket. It sits on the internal `metrics` network and serves three GET paths with sanitized summaries of this project's containers.
  - **API:** admin-only `/api/monitoring/*` (`api/monitoring.ts`).
