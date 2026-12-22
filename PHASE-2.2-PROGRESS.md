# Phase 2.2 progress (resume from here)

Plan: Surkhet-only streaming preprocessing gate → integration → verification. Do not reset/discard the uncommitted tree.

## Step 0 · Safety — DONE 2026-12-22
- Baseline: one commit `a77e394`; README.md modified; api/ db/ geo/ tests/ web/ docs untracked.
- Backup: `/tmp/claude-1002/s/011897789766/scratchpad/worktree-backup-20261222T081409.tar.gz` (excludes node_modules, .git) + `README.diff`.
- Prior evidence: `/tmp/satkar22.kIRXDJrT/maplog` — earlier national map.py run peaked at **1,845,936 KiB RSS (1.76 GiB), 54.9 s** → exceeds 1.28 GiB maintenance limit. This is the blocker milestone 1 must remove.
- Known defects: `geo/update.py` imports missing `build`; `geo/boundaries.tsv` missing; `003_geofabrik.sql` registers `geofabrik-nepal` enabled=true (inert until `geo_active` row exists).

## Step 1 · Surkhet streaming gate — DONE
Input: Geofabrik Nepal PBF, 415,541,473 bytes, MD5 f32ef5d416d56abdaa74993814e688aa (matches MD5 published at download time, saved in /tmp/satkar22.kIRXDJrT/nepal.md5), SHA-256 d06e9173aa2acdf315fac0bfbecd4bf0130fc4ad29be4660ae99a7b8026104c9, snapshot 2026-12-20T21:21:20Z. Copied to `~/.cache/satkar-geo/` (ext4; /tmp is tmpfs and would distort cgroup accounting). Geofabrik now publishes a newer file (MD5 e11291210a7635a10cfc292224541b68); not used.

Env: venv in scratchpad, osmium 4.4.0, shapely 2.2.0, Python 3.14.4. Script: `geo/surkhet.py`.

Command (wrapped by scratchpad/measure.sh, which samples cgroup memory.peak/memory.stat every 0.5 s):
`systemd-run --user --scope -p MemoryMax=768M -p MemorySwapMax=0 env OSMIUM_POOL_THREADS=2 OPENBLAS_NUM_THREADS=1 /usr/bin/time -v python geo/surkhet.py ~/.cache/satkar-geo/nepal-latest.osm.pbf OUT --md5 f32ef5d416d56abdaa74993814e688aa`

| run | change | cap | result | wall | peak RSS | cgroup peak |
|---|---|---|---|---|---|---|
| 1 | IdFilter on all 9,334 way-node ids | 768M | OOM-killed (kernel) | 52 s | 164 MiB before last pass | 768M |
| 2 | same, on disk | 1280M | OOM-killed | ~55 s | anon grew ~800 MB/s | 1,216,131,072 B |
| probe | Python set membership, full node scan | none | ok, 9,334 found | 410.7 s | 96 MiB | – |
| 3 | IdFilter batches of 1,500 ids | 768M | OOM-killed | 30 s | – | 768M |
| 4 | batches ≤256 distinct 2^22-id ranges + first-node bbox prefilter | 768M | **pass** | 54.75 s | 520.2 MiB | 522,207,232 B |
| 5 | ≤128 ranges (kept) | 768M | **pass** | 74.19 s | 366.2 MiB | 442,929,152 B |
| 6 | ≤128 ranges | 1280M | **pass** | 75.48 s | 367.4 MiB | 442,544,128 B |

Root cause of the earlier blocker: osmium `IdFilter` uses a dense id bitmap allocating 512 KiB per distinct 2^22-id range; Nepal node ids reach 1.45e10, so scattered ids are very expensive. The prior national `map.py` run used 1.76 GiB.

Result (runs 4–6 byte-identical, ndjson sha256 b5ba22bf…, boundary sha256 69816e6b…): **82 properties** — Hotel 28, Guesthouse 3, Restaurant 33, Cafe 18 (79 nodes, 3 closed ways). Boundary: relation 4586369 v50, admin_level 6, wikidata Q28589, 85 outer ways, 0 inner, 797 nodes, bounds 80.981,28.337–82.040,28.979, contains Birendranagar check point. Scanned 15,024 tagged nodes, 2,012 tagged ways (1,682 named candidates, 1,661 rejected by padded bbox on first node, 21 resolved). 8 node-lookup passes. Disk: PBF 397 MiB; outputs 20,469 + 13,717 + 1,949 bytes. Errors: none in passing runs.

**Gate: PASSED** (peak 367 MiB < 768 MiB target < 1.28 GiB limit).

Run 8 (repeat, 768M): byte-identical outputs, peak RSS 375,948 KiB, cgroup peak 442,798,080 B.
Final script (adds 9 municipality boundaries; run 7, 768M cap): exit 0, 75.46 s wall, peak RSS 369.8 MiB (378,696 KiB per time -v), cgroup peak 442,875,904 B. 10 relations, 156 ways, 3,119 boundary nodes. Municipalities tile the district (symmetric-difference gap 0.0). 82 properties: Birendranagar 70, Gurbhakot 8, Bheriganga 2, Panchpuri 1, Simta 1. Outputs: boundary 157,783 B, properties 16,373 B (sha256 f88243b4…), manifest 5,812 B. OSM names municipality 10488784 "Chaukure"; locations uses "Chaukune", recorded as an explicit alias in geo/surkhet-municipalities.tsv. Verified copy: `~/.cache/satkar-geo/surkhet-ba4d039b1cde/`.

## Step 2 · Integration — DONE
- `geo/load.py`: content-addressed version `ba4d039b1cded18b4f596e909dec60779564f4bc9f227ca7c3eb3afcf2ddb1c4`. Dry run, manifest hash check, 9 geo_boundaries, 82 geo_properties via COPY, geo_active pointer, geo_history row. Load time 0.04 s.
- `geo/update.py`: deferred the broken `from extract import build` import into the national `load()`. The national path is still unimplemented.
- API: job rows carry snapshot, dataset_scope and current_dataset, and POST returns the same shape. Geofabrik searches outside the district scope get 400.
- Dashboard: provider label with snapshot, scope note, source/version/current label per job, stale warnings for earlier Overpass samples and older snapshots. The newest stale job is not auto-opened. Optional Restaurant/Cafe for the offline provider.

## Step 3 · Verification — DONE
- Baseline before app changes: `npm run build && bash tests/local.sh`, 5/5 pass, 33.0 s.
- After: `npm run build && GEO_PYTHON=<venv>/bin/python bash tests/local.sh`: migrations twice, Python unit tests 3/3, node 5/5 including the new tests/geofabrik-workflow.js, 34.6 s.
- Real-data E2E: `GEO_PYTHON=… PLAYWRIGHT_DIR=… bash tests/surkhet-e2e.sh ~/.cache/satkar-geo/surkhet-ba4d039b1cde`, pass. 31 lodging properties shown (match_count 31), 1 manually imported (Aacharya, node 4505716691, dataset_version recorded). Seeded 10-listing Overpass job not auto-opened and labelled "Earlier live Overpass sample". Campaign members 0, business contacts 0, provider_usage rows 0, no non-loopback browser requests. API RSS 130 MiB, web 99 MiB. First attempt failed: the page crashed on the bare POST job row (no snapshot), fixed in API and UI.
- Docker: `docker build -t satkar:phase2-check .` + `bash tests/browser.sh` (Chrome, sandbox), pass. Containers: api 67 MiB, web 46 MiB, db 43 MiB. `docker compose --env-file .env.example config -q` OK.

## Still disabled / not done
Overpass live, email, SMS, automatic import, production deployment, git commit. National indexing, other districts, scheduled refresh. Geofabrik has newer snapshots than the one used.
