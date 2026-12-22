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
- AI: off by default. Add a provider in AI Intelligence, set a daily and monthly budget (0 blocks all
  requests), then turn AI on in Settings. Keys are stored encrypted under `APP_SECRET`.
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

`.github/workflows/ci.yml` runs the API, provider, geo, worker and dashboard tests on every push and pull
request. It also validates the compose file and builds the images. It never deploys.
