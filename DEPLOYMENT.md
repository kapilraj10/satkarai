# Deploying Satkar AI on an Ubuntu VPS (8 GB RAM)

This guide is for a single Ubuntu 24.04 VPS that may already run other applications. Nothing here changes
other applications: the dashboard listens on `127.0.0.1:3000` only, and ports 80/443 are used only if you
choose the optional Caddy proxy.

**Not done yet:** nothing has been deployed to a production VPS. Coverage is limited to districts processed
after deployment and listed under Geographic Coverage. Do not describe the platform as covering all of Nepal
until each district shows as processed there.

## 1. Memory budget

| Service | Limit | Idle (measured locally) | Notes |
|---|---|---|---|
| db (PostgreSQL 18) | 2 GiB | ~46 MiB | `shared_buffers=384MB`, 40 connections |
| redis | 512 MiB | ~5 MiB | discovery queue, rate limits |
| api (NestJS) | 768 MiB | ~49 MiB | V8 heap capped at 384 MiB |
| web (Next.js) | 768 MiB | ~49 MiB | |
| worker (map research) | 1280 MiB | ~36 MiB | one district at a time; child stopped above Settings → memory limit (default 768 MiB) |
| monitor (collector) | 128 MiB | ~30 MiB | samples every 30 s; ~66 ms CPU per cycle (about 0.2 % of one core) |
| docker-metrics | 64 MiB | ~14 MiB | only service with the Docker socket; idle except when the collector asks |
| caddy (optional) | 128 MiB | — | only with `--profile proxy` |

Limits total about 5.5 GiB, which leaves headroom for the OS and other applications. Measured preprocessing
of a real district (Surkhet) peaked at about 370 MiB and took about 75 s.

## 2. First installation

```bash
# Docker Engine and the compose plugin (skip if already installed)
sudo apt-get update && sudo apt-get install -y ca-certificates curl git
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"   # log out and back in

# Code
sudo mkdir -p /opt/satkar && sudo chown "$USER" /opt/satkar
git clone https://github.com/kapilraj10/satkarai.git /opt/satkar   # private repo: use a deploy key or token
cd /opt/satkar

# Secrets: never commit .env
cp .env.example .env
chmod 600 .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 32)/" .env
sed -i "s/^APP_SECRET=.*/APP_SECRET=$(openssl rand -hex 32)/" .env
mkdir -p providers backups && chmod 700 backups

# Build and start (migrations run automatically when the API starts)
docker compose build
docker compose up -d --wait
curl -fsS http://127.0.0.1:3000/api/health      # {"ready":true}

# First administrator (password is read from stdin, never from the command line)
read -rs -p "Admin password (12+ chars): " P; echo
printf '%s' "$P" | docker compose exec -T api node dist/user.js you@yourcompany.com admin; unset P
```

## 3. HTTPS: choose one

**A. The VPS already runs nginx** (recommended when other sites exist):

```bash
sudo cp deploy/nginx-satkar.conf /etc/nginx/sites-available/satkar
sudo sed -i 's/satkar.example.com/YOUR.DOMAIN/' /etc/nginx/sites-available/satkar
sudo ln -s /etc/nginx/sites-available/satkar /etc/nginx/sites-enabled/satkar
sudo nginx -t && sudo systemctl reload nginx
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d YOUR.DOMAIN
```

**B. Nothing else uses ports 80/443:** set `SATKAR_DOMAIN=YOUR.DOMAIN` in `.env`, point DNS at the VPS, then:

```bash
docker compose --profile proxy up -d
```

Caddy obtains and renews the certificate automatically and adds HSTS.

**C. Cloudflare Tunnel** (no open inbound ports):

```bash
# Install cloudflared from Cloudflare's package repository, then:
cloudflared tunnel login
cloudflared tunnel create satkar
cloudflared tunnel route dns satkar YOUR.DOMAIN
cat > ~/.cloudflared/config.yml <<EOF
tunnel: satkar
credentials-file: /home/$USER/.cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: YOUR.DOMAIN
    service: http://127.0.0.1:3000
  - service: http_status:404
EOF
sudo cloudflared service install
```

The dashboard sends its own security headers (CSP, `X-Frame-Options: DENY`, nosniff, no-referrer). The API
sends `Cache-Control: no-store` on every response.

## 4. Activating research after deployment (no code changes)

Everything is controlled from the dashboard by an administrator:

1. **Geographic Coverage:** check which districts are `ready`. Districts marked `needs-review` have municipality
   names that differ from OpenStreetMap. Open the district and approve each match only after checking it.
   Districts marked `unsupported` have municipality boundaries missing from OSM and cannot be processed.
2. **Settings → Research engine:**
   - Turn on **Allow extract downloads** once, so the worker can fetch the Geofabrik Nepal extract
     (about 400 MB). The download is verified against its published MD5. Alternatively, copy an extract you
     have verified into the `mapcache` volume as `<md5>.osm.pbf`; the worker re-checks the MD5 before use.
   - Turn on **Autonomous research**.
3. **Research Center:** select districts and queue them, or create a recurring schedule in **Job Scheduler**.
4. Watch **Autonomous Discovery** and **System Monitoring**. Failures retry with backoff, and you are notified.

Queue districts a few at a time at first. Check results in the Business Directory before scaling up.

## 5. Backups, restore and rollback

```bash
# Nightly backup at 02:15, kept 14 days (BACKUP_KEEP_DAYS)
( crontab -l 2>/dev/null; echo "15 2 * * * cd /opt/satkar && deploy/backup.sh >> backups/backup.log 2>&1" ) | crontab -

deploy/backup.sh                                   # on demand
deploy/restore.sh backups/satkar-YYYYMMDDTHHMMSSZ.dump   # asks for confirmation; replaces all data
```

Copy `backups/` off the server regularly (for example `rsync` to another host). A backup kept only on the same
VPS does not protect against losing the VPS.

The backup and restore round trip is tested in `tests/browser.sh`.

**Updates with automatic rollback:**

```bash
deploy/deploy.sh                  # back up, deploy origin/main, health-check, roll back code if unhealthy
deploy/deploy.sh v1.2.0           # a tag or commit
deploy/deploy.sh --rollback       # previous code
ROLLBACK_RESTORE_DB=yes deploy/deploy.sh --rollback   # previous code and the pre-deploy database backup
```

Migrations only add tables and columns, so earlier code keeps working against a newer schema. Restore the
database only if a release damaged data.

## 6. Operations

```bash
docker compose ps                                  # health of every service
docker compose logs -f --tail=200 api worker       # logs are rotated (3 × 10 MB per service)
docker compose restart worker                      # interrupted research is re-queued automatically
docker stats --no-stream                           # memory per container
```

- Email: internal report delivery is switched off by default. Even when switched on, the SMTP transport is
  not built yet, so reports are only stored. Outreach email and SMS do not exist in this release.
- AI: off by default, and zero-cost mode is on. See §6b before enabling a provider.
- Public Overpass requests are disabled (`OSM_LIVE=false`).

## 6a. VPS monitoring

**System Monitoring** (administrators only) shows the following:
- **Host:** information and CPU (overall, per core, I/O wait, steal, load, temperature where a sensor is exposed).
- **Memory:** RAM, swap and memory pressure.
- **Storage:** filesystems, disk throughput and latency, and the sizes of the database, the Geofabrik cache, the backups and the Docker volumes.
- **Network:** traffic and error rate.
- **Latency:** API, web, PostgreSQL, Redis, plus optional DNS and external checks.
- **Containers:** state, health, CPU, memory, limit, network, restarts and uptime.
- **Application:** state of the app services.
- **History:** 1 hour, 24 hours, 7 days and 30 days.
- **Alerts:** configurable rules and alert history.

How it is collected:
- **`monitor`** (the collector) reads the host's `/proc` (read-only bind mount), `/etc/hostname` and `/etc/os-release`. It
  checks the internal health endpoints and stores one sample per interval in PostgreSQL. It has no Docker socket, a read-only
  root filesystem, all capabilities dropped and `no-new-privileges`. Only one collector writes at a time (advisory lock).
- **`docker-metrics`** is the only service with `/var/run/docker.sock`.
  - It answers just `GET /containers`, `/volumes` and `/health`, with summaries of this Compose project's containers only.
  - It never returns environment variables, labels, mounts or commands, and sends only GET requests to Docker.
  - It sits on the internal `metrics` network, which only the collector joins, so the API and web containers cannot reach it.
  - Its socket mount is `:ro`, but that does not limit API calls. The restriction comes from the service's own code and from
    network isolation, so keep the image under your control.
- **Host metrics vs container metrics:** the page labels which it shows. If `/proc` is not mounted, the collector reports
  "container view only".
- **Unavailable vs zero:** values that cannot be measured are stored as null and shown as "Unavailable". Examples: CPU on the
  first sample, temperature on most VPSs, and containers when docker-metrics is down.

Settings → Monitoring (all optional):

| Setting | Default | Notes |
|---|---|---|
| Sampling interval | 30 s | 10–300 s |
| Raw retention | 48 h | ≈ 2.7 KB per sample, about 15 MB at 30 s |
| History retention | 31 days | five-minute rollups (average and peak), about 17 MB |
| Resolved alert retention | 90 days | |
| DNS check name | empty (off) | one approved host name, e.g. your own domain |
| External endpoint checks | empty (off) | up to five approved HTTPS URLs, HEAD request every 5 minutes |
| Internal email for alerts | off | records `not-implemented`; the SMTP transport is not built, nothing is sent |

**Alert rules** are edited on the System Monitoring page:
- **Threshold-based:** high CPU (90 % for 5 min), low available RAM (< 10 % for 2 min), disk (> 85 %), API latency (> 1500 ms
  or failing, for 2 min).
- **State-based:** unhealthy or stopped container, database connection failure, worker failure, unexpected restart
  (container restart count increased, or server reboot).

When an alert fires or resolves, administrators get a dashboard notification.

A planned `docker compose stop` (for example during a restore) also raises an "unhealthy container" alert. It resolves once
the service is back.

The backup directory is mounted read-only so the collector can report its size. Create it before the first start
(`mkdir -p backups`). Otherwise Docker creates it owned by root and `deploy/backup.sh` cannot write to it. To use another
path, set `BACKUP_DIR`.

```bash
docker compose logs --tail=50 monitor docker-metrics   # collector and Docker metrics service
docker compose exec -T db psql -U satkar -d satkar -c "SELECT at, metrics->>'cpu_pct' cpu FROM monitor_samples ORDER BY at DESC LIMIT 5"
```

## 6b. AI providers (optional)

Lead scores, summaries and district briefings are computed locally and need no provider. A provider only adds
a short narrative. The defaults make no external AI request:
- `ai.enabled` is off.
- Zero-cost mode is on.
- No provider is approved.

**How a request is handled**
1. Providers that are **approved and enabled** are tried in priority order (lower number first). Reorder them
   with ↑/↓ on the AI Intelligence page.
2. A provider is skipped when its status is anything other than Ready:
   - **Not Configured:** no key, no model, prices of 0 without the no-charge confirmation, or a key that the
     current `APP_SECRET` cannot decrypt.
   - **Disabled:** not approved, or switched off.
   - **Rate Limited:** the provider returned HTTP 429. It is skipped until its `Retry-After`, or 60 s.
   - **Unavailable:** the circuit breaker is open after 3 consecutive failures. The pause is 60 s, doubling
     with each further failure up to 15 min. One success closes it, as does **Reset circuit**.
   - **Budget Exhausted:** a daily or monthly USD budget, the request limit or a token limit is used up, or
     zero-cost mode blocks the provider.
3. Before each call, the **worst-case cost** is reserved in one PostgreSQL transaction, with the provider row
   locked. The worst case is the prompt at about 3 characters per token plus the full output limit.
   Concurrent requests therefore cannot exceed a budget together. After the call, the reservation is replaced
   by the actual figure. A reservation older than 10 minutes, left by a crashed process, is closed and charged
   at its reserved amount.
4. Each request has a timeout (default 30 s). Server errors (5xx) and network errors are retried up to
   `max_retries` times (0–2, default 1), with backoff. Timeouts, rate limits, authentication errors and
   invalid answers are not retried; the next provider is tried instead.
5. An answer is rejected, and the next provider tried, in these cases:
   - It is empty or shorter than 20 characters.
   - It is longer than 4,000 characters.
   - It is a refusal or safety block.
   - It contains an email address, phone number or link. The facts sent never contain these, so they would
     be invented.
6. If no provider succeeds, the local rule-based text is used, with a note listing each provider's reason.

**Data sent to a provider (minimization)**
- Only allow-listed fields are sent.
  - Lead summaries: category, municipality, district, province, stage, review state, number of sources,
    verification, and whether a street address exists.
  - District briefings: aggregate counts and the caveat notes.
- Free-text notes, contact details, exact addresses, user data and identifiers are never sent.
- Business names are sent only when **Share business names** is on (default off). Homestay names can be
  personal names.
- Any email address, phone number or link inside a sent value is replaced with `[removed]`.
- Prompts longer than the provider's maximum prompt characters are not sent.
- The usage table records which field names were sent with each request.

**Costs: estimated vs actual**
Each usage row records a `cost_basis`:
- `provider-reported`: the provider returned a cost with its response.
- `calculated`: the provider's reported token counts × your configured prices.
- `estimated`: the provider reported no usage, for example after a timeout. The reserved worst-case amount is
  charged.
- `none`: nothing was charged, for example a failed connection or an HTTP error.

Dashboard totals add the bases together but show them in separate columns. Your provider's invoice is the
authoritative record. Keep the configured prices in step with the provider's price list.

**Configuring a provider for production**
1. Confirm `APP_SECRET` is set (at least 32 characters) and backed up. Keys are encrypted with AES-256-GCM
   under it. If it changes, stored keys stop decrypting: the provider shows *Not Configured* and the key must
   be entered again. Never rotate it casually.
2. In **AI Intelligence → Add provider**, enter the following:
   - The type and model.
   - The key. It is stored encrypted and never shown again; it is absent from API responses, logs and the
     frontend.
   - The prices from the provider's price list.
   - Small budgets, for example a daily budget of 0.50 USD and a monthly budget of 5 USD.
   - A request limit, and optionally token limits.
3. Click **Test connection**. This only looks up the model, so it generates no tokens and is not billed: the
   Anthropic SDK `models.retrieve`, `GET /models/{model}` for OpenAI-compatible endpoints, and
   `GET /v1beta/models/{model}` for Gemini.
4. Review the provider's terms, billing and data processing, then tick **Approved**, then **enable** it.
   Enabling without approval is refused.
5. Decide on zero-cost mode:
   - Leave it **on** if every provider is confirmed no-charge (prices 0 and **Confirmed no-charge** ticked,
     for example a free plan with billing disabled on the provider's side).
   - Otherwise turn it **off**. Paid requests then run only within each provider's budgets.
6. Optionally click **Test generation**. It sends one synthetic prompt about "Example Test Lodge" with a
   64-token output limit, through the same budget and zero-cost checks. It may be billed.
7. Turn on **AI narratives** (Settings or the AI page).
8. Watch the **Last 24 h** column and the usage tables. The column shows ok, errors, invalid answers, rate
   limits, timeouts, and p50/p95 latency.

Disable a provider with its switch. Withdrawing approval also disables it, and **Delete key** removes the
stored key. Every change is written to the audit log.

## 7. Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | yes | Database password (`openssl rand -hex 32`) |
| `APP_SECRET` | yes | Encrypts stored AI keys; keep stable |
| `WEB_PORT` | no (3000) | Dashboard port on 127.0.0.1 |
| `SATKAR_DOMAIN` | proxy profile | Domain for Caddy HTTPS |
| `API_RATE_LIMIT` | no (600) | Requests per session or IP per 5 minutes |
| `PUBLIC_SOURCE_HOSTS` | no | Hosts allowed as manual-import sources |
| `DISCOVERY_SEARCH_URL`, `DISCOVERY_SEARCH_TOKEN` | no | Reviewed licensed search adapter (empty = off) |
| `OSM_LIVE`, `OSM_OVERPASS_URL` | no | Keep off unless you run your own Overpass |
| `BACKUP_DIR` | no (`./backups`) | Backup directory; mounted read-only into the collector to report its size |

## 8. Continuous integration

On pushes to main and pull requests, `.github/workflows/ci.yml` runs typechecking, the production
build and the API, provider, geo, worker and dashboard tests. It never deploys.

Run `bash tests/docker.sh` to repeat the Docker job locally. It builds both production images,
starts a disposable Compose project, checks the API and web health endpoints, reruns the migrations,
compares the migration ledger with the SQL files, checks Redis and waits for a worker heartbeat.
It uses random credentials and removes its own test volumes when finished.

For an existing installation, keep the same Compose project, volumes and `.env` including `APP_SECRET`.
Back up the database before updating. Rebuild the images and recreate the services with the matching
Compose file. The API image starts in `/app`, runs `node dist/migrate.js` against `/app/db` and starts
`node dist/main.js` only on success. Remove any obsolete override that invokes `api/migrate.js`.
