# Satkar AI · master progress

Updated after each milestone. Detailed Phase 2.2 measurements: [PHASE-2.2-PROGRESS.md](PHASE-2.2-PROGRESS.md).

Ground rules for this platform phase: no new national download, no new district research, no paid API or AI request, no outreach (email/SMS), no automatic lead import, no production deployment. Real data = the verified Surkhet dataset (Geofabrik snapshot 2026-12-20, version `ba4d039b1cde…`, 82 properties). Everything else in tests is a **synthetic fixture** and is labelled as such.

## 0 · Audit of the starting state (2026-12-22)

Repository: one commit (`a77e394`, README stub); everything else uncommitted. Backup before this phase: `/tmp/claude-1002/s/011897789766/scratchpad/worktree-backup-20261222T081409.tar.gz` (pre-2.2). Baseline tests at start of this phase: `bash tests/local.sh` 5/5 node suites + 3 Python tests pass; real-data E2E and Docker Chrome smoke pass.

| Phase | Status | Evidence |
|---|---|---|
| 1 · Review workspace (auth, leads, consent, drafts, audit) | Complete | tests/api.test.js, tests/upgrade.js |
| 2 · Discovery and review (sandbox, queue, import) | Complete | tests/discovery.js, tests/browser.js |
| 2.1 · OSM/Overpass provider | Complete, **disabled** (OSM_LIVE=false) | tests/osm.test.js, osm-workflow.js |
| 2.2 · Offline Geofabrik Surkhet | Milestone 1 complete (Surkhet only) | geofabrik-workflow.js, surkhet-e2e.sh |
| 3/4 · Outreach | Out of scope, blocked by design | — |

Gaps found at start: single-page UI (Discover + Leads only); no multi-district pipeline (only Surkhet crosswalk; `geo/update.py` national path unimplemented); no research job queue/scheduler for preprocessing; no settings, users, notifications, monitoring, reports, AI configuration, directory or CSV export; no backups, reverse-proxy, CI or deployment docs; API rate limiting only on login; no security headers.

## Milestones

Status legend: ☐ not started · ◐ in progress · ☑ done (with test evidence)

- ☑ M1 Audit + this file
- ☑ M2 Multi-district geo pipeline. `geo/district.py` (generic), `geo/surkhet.py` now a wrapper. Parity: both produce byte-identical Surkhet output (properties sha256 f88243b4…, boundary 8e84b109…) under a 768 MiB cgroup, peak 368–369 MiB, 87–93 s. Crosswalk `geo/nepal-crosswalk.tsv` (+ `db/004_platform.sql` seed): candidate relations checked against relation tags of the verified snapshot (one relation pass): 732/753 municipalities mapped (619 exact, 89 spelling variants, 24 need admin review); 21 municipalities in 6 districts unmapped (Nawalparasi East, Rukum East, Rukum West, Banke, Pyuthan, Rupandehi) → those districts are **unsupported**. Geometry is only verified when a district is processed. `geo/load.py` activates per district (`geo_district_active`).
- ☑ M3 Research worker `geo/worker.py` (PostgreSQL queue, single worker). Tests `tests/worker_test.py` 7/7 on a SYNTHETIC PBF (`tests/fixtures/make_pbf.py`): disabled default, review blocking + approval, completion and load, duplicate prevention, retry with exponential backoff, cancel, pause, memory-limit kill, restart recovery, sequential schedule, resource waiting, temp cleanup.
- ☑ M4 API: research, settings, directory, CRM, sources, monitoring, activity, notifications, users, AI, reports
  - `api/platform.ts` (controller), `api/ai.ts` (AES-256-GCM keys under APP_SECRET, HTTPS/no-private-host guard,
    budgets and daily request limit checked before any request, deterministic score/summary/opportunity),
    `api/reports.ts` (6 kinds), `api/monitor.ts` (null = unavailable), `api/csv.ts` (formula-injection escaping).
  - Discovery now pins a per-district version (`geo_district_active`); geofabrik searches require a district
    with a processed dataset and reject categories that dataset did not process.
  - Report scheduler: advisory lock 71824; delivery recorded as `disabled` or `not-implemented` (no SMTP built).
  - API-wide: `Cache-Control: no-store`, nosniff, no-referrer; 600 requests / 5 min per session or IP (Redis).
  - Anthropic provider uses the official SDK with `claude-opus-5-5` default, effort `low`, and the server-side
    refusal fallback (`fallbacks: "default"`) on models that support it.
  - Evidence (2026-12-22): `npm run build` OK; `tests/local.sh`: Node 5/5 (new `tests/platform.js` inside
    api.test.js), geo 3/3, worker 7/7, migrations applied twice. AI path tested only against a loopback mock;
    no paid request was made.
- ☑ M5 Dashboard: 15 pages, themes, responsive, states
  - `web/app/page.js` shell (hash routing, role-aware nav, unread badge, dark/light theme stored in
    localStorage; session token in memory only), `web/app/ui.js` (loading/error/empty states, searchable
    paginated tables, "Unavailable" for unmeasured values), `web/app/views/*.js` (15 pages),
    `web/app/drafts.js` (Phase 1 drafts/consent workflow, unchanged, now a Lead Management tab).
  - Evidence (2026-12-22): `tests/dashboard.sh` (Chrome, disposable services, synthetic Manang fixture) passed:
    all 15 pages load without error states; 77 districts listed by province; two Manang review names approved in
    the UI; research queued while disabled, enabled in Settings, one worker pass processed it; directory showed 4
    rows; manual add → CRM approve/tags; deterministic summary without key; coverage report + CSV download;
    notifications; dark mode; no overflow at 390 px; viewer sees 13 pages (12 since M9 made System Monitoring admin-only) and no write controls; no external
    requests; no token in storage.
  - Real-data regression (`tests/surkhet-e2e.sh` with the Phase 2.2 Surkhet output, no new preprocessing):
    passed — 82 properties loaded, version ba4d039b1cde, 31 lodging results, one manual import, old sample
    not shown as current, 0 contacts, 0 campaign members, 0 network quota rows.
- ☑ M6 Security hardening
  - **Web pages:** the Next.js server sends a CSP (no third-party origins, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, nosniff, no-referrer, a permissions policy and COOP, and drops the `X-Powered-By` header.
  - **API:** every response has `Cache-Control: no-store`, nosniff and no-referrer, and each session or IP is limited to `API_RATE_LIMIT` requests per 5 minutes (tested).
  - **Unchanged:** login throttling, scrypt password hashing, session tokens stored as digests and kept in browser memory only (the dashboard test checks that `localStorage` holds only the theme), and append-only audit and consent tables.
  - **Users and roles:**
    - Admins cannot demote or deactivate themselves, and at least one active admin always remains; changes are serialized with a table lock.
    - Changing a user's role, password or status ends their sessions (tested).
    - Viewers cannot see admin pages or write controls (tested in the API and the browser).
  - **CSV exports:** cells that would start a spreadsheet formula are escaped (tested).
  - **AI provider URLs:** the SSRF guard requires HTTPS and refuses IP literals, local names and URLs containing credentials (tested). Keys are AES-256-GCM-encrypted and never returned (tested).
  - **Secret scan:** no secrets in the working tree. `.gitignore` covers `.env*`, `backups/`, `*.dump`, `*.pbf` and Python virtual environments.
  - `APP_SECRET` and `POSTGRES_PASSWORD` are required by compose; there are no hardcoded production passwords.
- ☑ M7 Deployment: compose, proxy, backups, CI, docs
  - **Compose:** new always-on `worker` service, idle until research is enabled, with the 1280 MiB limit and 2 CPUs kept. The `maps` maintenance profile is kept. API and web have health checks, every service has log rotation, and `APP_SECRET` is required. An optional `proxy` profile runs Caddy with automatic HTTPS and HSTS; the dashboard stays on 127.0.0.1 only.
  - **`deploy/`:** `Caddyfile`, `nginx-satkar.conf` (for a VPS that already runs nginx), `backup.sh` (verified dump, sha256 checksum, retention), `restore.sh` (checksum check, confirmation), and `deploy.sh` (pre-deploy backup, health-checked deploy, automatic code rollback, `--rollback`).
  - **Docs:** `DEPLOYMENT.md` gives exact Ubuntu commands, three HTTPS options (existing nginx, Caddy, Cloudflare Tunnel), the steps to activate research without code changes, and backup, restore, rollback, the environment variables and the memory budget.
  - **CI:** `.github/workflows/ci.yml` runs the harness and the dashboard test, validates compose and builds the images. It never deploys.
  - **Evidence (2026-12-22):** `tests/browser.sh` passed. It built both images, brought the stack up with `--wait` (all healthy, worker reported `disabled`), ran the Chrome workflow and a backup and restore round trip (deleted lead restored, API healthy afterwards). Idle memory: api 49 MiB, web 49, db 46, worker 36, redis 5.
- ☑ M8 Full test pass (2026-12-22)

## Final verification (2026-12-22)

Another local session was running the app on ports 3000, 3001 and 56389. It was left untouched. The harness ports and the Next build directory (`NEXT_DIST_DIR`) are now overridable, and the final runs used API 3011, web 33133, PostgreSQL 55448, Redis 56399 and `.next-test`.

| Check | Result |
|---|---|
| `tsc` + `next build` | OK |
| `tests/local.sh`: migrations applied twice, Phase 1 preservation | passed |
| geo unit tests | 3/3 |
| Node suites (API, OSM, provider, licensed adapter, platform API incl. rate limit) | 5/5 |
| Research worker tests (synthetic fixture) | 7/7 |
| `tests/dashboard.sh`: 15 pages in Chrome, research → directory → CRM → reports, viewer role, mobile, dark mode | passed |
| `tests/surkhet-e2e.sh`: real Surkhet data (82 properties, version ba4d039b1cde), no new preprocessing | passed (31 lodging, 1 manual import, 0 contacts, 0 quota) |
| `tests/browser.sh`: Docker stack, health checks, Chrome workflow, backup and restore round trip | passed on the final code (idle: api 49, web 49, db 47, worker 48, redis 6 MiB) |
| `docker compose config -q` with `.env.example` values | OK |
| M9 monitoring: `tests/local.sh` (incl. `tests/monitoring.js`), `tests/dashboard.sh`, `tests/browser.sh` | passed after M9 (2026-12-22) |
| Secret scan of every file to be committed | clean |

The Surkhet dataset was not modified; it was only loaded into disposable test databases. No district research, dataset download, paid API request, outreach or deployment was performed.

## M9 · VPS monitoring and system health (2026-12-22) ☑

**Built**
- **`db/005_monitoring.sql`:** raw samples, five-minute rollups `{key: [avg, max, n]}`, 8 alert rules, alert history (one open alert per rule and subject), and 8 `monitor.*` settings.
- **`api/collect.ts` and `api/collector.ts` (service `monitor`):**
  - Host: server info, CPU (overall, per core, I/O wait, steal), load, temperature, RAM, swap and PSI pressure, filesystems, disk I/O and latency, network.
  - Storage: database size and connections, Geofabrik cache, backups, Docker volumes.
  - Probes: PostgreSQL, Redis (minimal RESP client), API, web, plus optional DNS and approved HTTPS endpoints.
  - Application: BullMQ waiting and failed counts, research failures and queue wait, worker heartbeat.
  - Alerts are evaluated against durations. Restarts are detected, including across a collector restart or reboot (state restored from the last sample). A database outage is recorded once the database is back.
  - Retention is pruned every 10 minutes. Advisory lock 71825 keeps it to a single writer.
- **`api/dockermetrics.ts` (service `docker-metrics`):** the only holder of the Docker socket. It answers three GET paths with sanitized summaries of the project's containers and volumes, on an internal-only network.
- **`api/monitoring.ts`:** admin-only `GET monitoring/overview`, `history?range=1h|24h|7d|30d`, `alerts` (with paging and CSV) and `PATCH monitoring/rules/:key` (audited, range-checked). API request p50, p95 and 5xx rate over 5 minutes come from middleware. `GET /api/system` is now admin-only.
- **Web:**
  - `web/app/charts.js`: dependency-free SVG line charts with crosshair tooltips, legends, end labels, gap breaks, isolated-sample dots and a table view, plus meters. The palette is validated with the dataviz validator: all checks pass in dark mode; in light mode three slots are below 3:1, covered by labels and the table view.
  - `views/system.js`: a premium monitoring page. The page and its nav entry are admin-only.
  - Settings → Monitoring group.

**Verified**
- **`tests/monitoring.js`** (in `tests/local.sh`). Real host values were checked against `os` and `/proc`: hostname, kernel, logical cores, per-core count, MemTotal, statfs, uptime and load. It also covers:
  - Probes, mock containers and volumes, and the 1 hour, 24 hour, 7 day and 30 day history (average ≤ peak), with key filtering.
  - Threshold validation per unit, duration gating, no duplicate open alerts, resolution, notifications (admin, `#/system`) and email `disabled` vs `not-implemented`.
  - Disabled rules, unhealthy containers, restart events, worker heartbeat, API failure, database outage and reboot events.
  - "Unavailable is never 0" (no Docker gives null), external-check settings validation, retention pruning (exactly the old rows) and auditing.
  - Viewer and sales get 403 on every monitoring path and on rule changes.
- **`tests/dashboard.sh`:** the real collector runs on the host.
  - The page shows "Collector online" and the hostname. The CPU chart draws a line and its hover tooltip works.
  - Table view, all four ranges, editing a rule threshold and alert history were exercised.
  - The page passed in dark mode and on a fully loaded 390 px layout without overflow. The viewer has 12 pages and `#/system` is blocked.
  - Screenshots were reviewed. Fixed as a result: a meter CSS class clash, clipped axis and end labels, and a stale value after saving a rule.
- **`tests/browser.sh` (Docker):**
  - The collector inside its container reported this host: hostname, Ubuntu 26.04.1 LTS, 4 cores, host RAM and host interfaces (not the container's).
  - It reported exactly the 7 project containers, all with memory limits, plus volume sizes.
  - docker-metrics: POST returns 405; `/containers/json`, `/v1.43/...`, `/images/json`, `/info` and `/containers/x/exec` return 404; no Env, Mounts, Labels or secrets appear; it cannot reach the API network. Only it has the socket (not in api, web or monitor).
  - `docker compose stop worker` opened an alert, which resolved after start. A Redis self-shutdown was recorded as "restart count 0 → 1".
- **Measured overhead:**

  | Item | Measurement |
  |---|---|
  | monitor memory | 29–32 MiB of 128 MiB |
  | docker-metrics memory | about 14 MiB of 64 MiB |
  | CPU per collection cycle | about 66 ms (about 0.2 % of one core at 30 s) |
  | Cycle time with Docker stats | about 1.5 s |
  | Storage per sample | about 2.7 KB, so 48 h of raw samples is about 15 MB and 31 days of rollups about 17 MB |

**Limitations**
- **Temperature:** Unavailable where the VPS exposes no sensor, which is common.
- **CPU and rates:** the first sample after a collector start has no CPU or rate values.
- **docker-metrics scope:** it runs as root with no capabilities, and its socket access is not limited by the `:ro` mount; the allowlist is in its code.
- **Email alerts:** not sent; the SMTP transport is not built.
- **DNS check:** only validated in tests, never run against a live DNS server.
- **Collector location:** it runs on the monitored host, so a total host outage appears only as a gap and an "offline" collector, not as an alert.

## M10 · AI provider reliability (2026-12-22) ☑

The existing architecture was kept: `api/ai.ts`, the `ai_providers`, `ai_usage` and `ai_outputs` tables, the AES-256-GCM keys under `APP_SECRET`, the SSRF guard, and the deterministic score, summary and opportunity. Encrypted keys are unchanged, and providers already enabled stay approved (`db/006_ai_reliability.sql`).

**What was built**
- **Priority and fallback:** priority, approval, the fallback chain over approved and enabled Anthropic, OpenAI-compatible and Gemini providers, and the local rule-based fallback (`narrate()` now takes structured facts).
- **Atomic budgets:** a `SELECT … FOR UPDATE` on the provider row, then a `reserved` usage row holding the worst-case cost, then settlement with the actual cost. Stale reservations are closed and charged as an estimate.
- **Limits:** daily and monthly USD, requests per day, and optional daily and monthly token limits.
- **Zero-cost mode:** setting `ai.zero_cost_mode`, default **on**. Only providers that are confirmed no-charge with zero prices may run.
- **Request handling:**
  - Per-provider timeout and retries (0–2, on 5xx and network errors only).
  - 429 sets a Rate Limited state from `Retry-After`.
  - Circuit breaker: 3 failures open it, with a 60 s pause doubling up to 15 min.
- **Answer validation:** rejects empty, too short or too long answers, refusals and safety blocks, missing text, and invented contact details or links.
- **Minimization:** per-purpose allow-lists; notes are never sent; names only when `ai.share_business_names` is on; emails, phones and links in values are scrubbed; a prompt-length cap; the fields sent are recorded.
- **Statuses:** Not Configured, Ready, Rate Limited, Budget Exhausted, Unavailable, Disabled, each with a reason. An undecryptable key, for example after an `APP_SECRET` change, shows as Not Configured.
- **Cost basis:** each usage row records `provider-reported`, `calculated`, `estimated` or `none`, and the usage API sums them separately.
- **Endpoints** (admin only, audited):
  - `PATCH ai/providers/:id` (enable, approve, priority)
  - `POST ai/providers/order`
  - `POST ai/providers/:id/test` (`auth`: model lookup with no tokens; `generate`: synthetic prompt through budgets and zero-cost mode)
  - `POST ai/providers/:id/reset`
  - `GET ai/usage`, now with daily and monthly groups, latency, attempts and fields sent
- **Dashboard:** global switches; provider table with order controls, status badges (icon and text), approve and enable switches, today and month spend and tokens, a last-24 h column (ok, errors, invalid, rate limited, timeouts, p50/p95), last test, and test, reset, edit and delete-key actions; usage tabs (daily, monthly, recent).

**Evidence.** Every test used loopback mocks and synthetic records. No external AI request was made and nothing was billable.
- **`tests/ai.js` (new)**, which has mock servers that speak the Anthropic, OpenAI-compatible and Gemini APIs. It covers:
  - Approval is required to enable a provider.
  - Zero-cost mode blocks priced providers, so 0 mock calls were made and the local text came back. A no-charge provider at zero prices runs.
  - Fallback order Anthropic → OpenAI → Gemini: a 500 is retried exactly once, and a 429 is not retried and makes the provider Rate Limited and skipped.
  - The breaker opens after 3 failures, sends no request while open, and closes on a success.
  - A timeout (2 s) is not retried and is charged as an estimate.
  - Empty answers, invented phone numbers, Gemini safety blocks, Anthropic refusals and missing text all fall through. The tokens of invalid answers are still counted.
  - A provider-reported cost is kept apart from a calculated one.
  - Minimization: the notes' phone number and email, "Owner Ram" and the business name were absent from the mock request body; the name was sent only after opt-in.
  - **10 concurrent requests against a budget for exactly 3 worst-case requests: 3 reached the provider, 7 were blocked, spend was 0.30 of 0.35 USD, and none were left in flight.**
  - The token limit blocks; an abandoned reservation is closed as an estimate.
  - The connection test made no usage rows. Through the SDK it ran 1 Anthropic model lookup; a 401 gave a safe message with no key echoed.
  - The generation test is blocked by zero-cost mode and works when that mode is off.
  - Ordering, and withdrawing approval disables the provider.
  - Keys appear in no API response or usage error.
  - A changed `APP_SECRET` makes the provider Not Configured.
- **`tests/platform.js`:** the existing budget-0 and request-limit assertions were updated for the zero-cost default.
- **`tests/local.sh`:** rc=0, Node 5/5, geo 3/3, worker 7/7, migrations applied twice.
- **`tests/browser.sh` (Docker):** rc=0. Migration 006 applied in the container stack; api 50 MiB of 768; backup and restore passed.
- **`npm run build`:** OK.
- **`tests/dashboard.sh`:** rc=0. The zero-cost switch is on by default; a keyless provider shows "Not Configured · No API key stored" with Test and Enable disabled; usage tabs. The screenshot was reviewed.

**Limitations**
- **No live provider check.** No real Anthropic, OpenAI-compatible or Gemini endpoint was called, so response shapes are tested only against mocks written from the public API formats. Run **Test connection** (not billed) after deployment, then one **Test generation** with a small budget.
- **Costs are not invoices.** "Calculated" uses your configured prices, and only OpenAI-compatible responses that include `usage.cost` give a provider-reported cost. Anthropic and Gemini costs are calculated. Keep prices current.
- **Worst-case reservation is conservative:** about 3 characters per token plus the full output limit. A budget can show as exhausted slightly before real spend reaches it.
- **Time zone:** day and month boundaries use the database time zone (UTC in the Compose stack).
- **No provider quota API:** quota is inferred from 429 answers and the configured limits; a provider's remaining quota is not queried.
- **No streaming:** narratives are short (≤ 4,000 output tokens) and requests are not streamed.
- **Breaker scope:** breaker state is per provider and shared by API instances through the database. It is not per model or per purpose.

## Bugs found and fixed during this phase

- **Worker recovery notification:** `recover()` unpacked dict rows as tuples, so the notification read "Research for district recovered" instead of naming the district. Fixed in `geo/worker.py`, with a test assertion.
- **Platform API:** the audit and consent tables use `recorded_at`, not `created_at`. Fixed before release, caught by `tests/platform.js`.

## Remaining work / blockers

- **No production deployment.** It needs explicit approval and VPS access; follow DEPLOYMENT.md.
- **No research beyond Surkhet.** Only Surkhet has real data. Other districts are processed after deployment, once an admin enables research (and allows the one-time extract download, or copies a verified extract). Do not claim national coverage until Geographic Coverage shows it.
- **Unsupported districts:** 6 (Nawalparasi East, Rukum East, Rukum West, Banke, Pyuthan, Rupandehi), because 21 municipality boundaries are missing from OSM. They are not fabricated.
- **Names to review:** 24 municipality names need admin review in Geographic Coverage before their districts can run.
- **Email:** the SMTP transport is not built. Report email is recorded as `disabled` or `not-implemented`. Outreach email and SMS are out of scope.
- **AI providers:** tested only against loopback mocks of the three APIs (M10). No paid request was made. After deployment, run the non-billable **Test connection**, then one **Test generation** with a small budget before turning zero-cost mode off (DEPLOYMENT.md §6b).
- **Real-provider check after deployment:** the Anthropic path uses the official SDK (`claude-opus-5-5` by default, effort `low`, server-side refusal fallback where supported), but has not been tested against the live API.
