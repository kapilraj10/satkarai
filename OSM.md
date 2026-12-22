# Phase 2.1 · Nepal hospitality discovery

## Provider decision

| Option | Cost and suitability |
| --- | --- |
| OpenStreetMap via Overpass | Selected. [OSM data](https://www.openstreetmap.org/copyright) carries no license fee. Attribute OpenStreetMap contributors and comply with the [ODbL](https://opendatacommons.org/licenses/odbl/1-0/), including applicable share-alike requirements before public use or distribution. Keep original object URLs. Hosting and contracted endpoints have separate costs. |
| [Geofabrik Nepal extract](https://download.geofabrik.de/asia/nepal.html) | Free OSM data for offline processing. A full national download and indexing pipeline is unnecessary for a ten-feature pilot. |
| [Geoapify Places](https://www.geoapify.com/places-api/) | [Pricing](https://www.geoapify.com/pricing/) lists 3,000 free credits daily and a paid tier starting at USD 59/month. Confirm persistent sales database use and commercial production conditions under its [terms](https://www.geoapify.com/terms-and-conditions/) before adoption. |
| Google Places | Excluded because the [storage and extraction restrictions](https://developers.google.com/maps/documentation/places/web-service/policies) conflict with retaining business details in this workflow. |

Only OSM is integrated in this release. Coverage and attribution vary by listing. The [public Overpass service](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html) discourages use as an application backend. Keep the shared server out of deployed configuration. An internal endpoint behind an approved network gateway or a contracted instance with Nepal coverage is required for routine searches. Do not deploy a second map database on the 8 GB app server.

## Default and approval

No new schema migration or API key is required. The existing provider registry, queue, daily usage counter, review tables and audit path are reused. A fresh install leaves live discovery off. Before activation, document the endpoint owner, permitted use, storage and retention terms, attribution, cost, expiry date and approved daily limit. Endpoint access must permit this business use. Never use a proxy to bypass restrictions.

1. Add www.openstreetmap.org to the comma-separated PUBLIC_SOURCE_HOSTS list, retaining existing approved hosts. Set OSM_LIVE=true and OSM_OVERPASS_URL to the authorized HTTPS interpreter URL. No embedded credentials, query strings or redirects are supported. Restrict egress to the approved endpoint.
2. Run `docker compose up -d --build`. The API reads configuration at startup.
3. On operator approval, substitute the actual expiry date and approved daily limit (1–10) in `docker compose exec -T api node dist/osm-register.js --approve YYYY-MM-DD 1`. This registers osm-nepal and pins the endpoint and OSM terms using SHA-256. The date is inclusive. Registration makes no network request. The digest does not establish legal authorization.
4. In Discover choose OpenStreetMap, Karnali Pradesh and Surkhet. Leave municipality blank for the broadest district sample. Choose categories, press Search Hotels, inspect the source links, then select individual results only if import is intended. No campaign, contact permission or delivery is created.
5. Disable immediately with `UPDATE discovery_providers SET enabled=false WHERE id='osm-nepal';` in PostgreSQL. Set OSM_LIVE=false, clear OSM_OVERPASS_URL and recreate the API container. Reapprove any changed endpoint. An already submitted network request can finish.

## Isolated Surkhet smoke test

Only after explicit one-time approval, run `npm run build` and then `OSM_ONE_TIME_TEST=surkhet-10 node tests/surkhet-live.js --approved`. This separate manual check makes one public Overpass request for up to ten named accommodation features in Surkhet district. It uses the same query, response limits and normalization as the adapter. It prints unverified names, categories and attribution links to the terminal. It never writes the database, enables live mode or queues retries. Do not schedule it or use it as a production backend.

## Limits and interpretation

- The worker keeps the Phase 2 concurrency, pending-job and rate limits. Each request attempt consumes a daily quota unit. The client has an eight-second timeout and 2 MB response ceiling. The query requests a six-second server timeout and 32 MiB working memory.
- District selection uses Nepal administrative boundaries and an English district name. Spelling mismatches or missing tags may yield no results. Free-text locations are unavailable for this provider. Municipal filtering compares address tags after the ten-feature cap. These samples are unsuitable for estimating total inventory.
- Exact tourism tags map to hotel, resort, guest_house, homestay and lodge. Other tagging conventions may be missed. No star rating, current operation or contact status is inferred. Unverified records use the tagged address or a labeled map pin and the tagged city or labeled district. Coordinates can denote a feature's bounding box center.
- The adapter omits phone numbers, emails and websites from staged records. Canonical OSM object links remain available for human review. Existing normalized branch matching combines exact matches and retains source references. Differences in spelling, tags or pins can require manual review.
- Run `bash tests/local.sh` after building to test the worker with a mocked HTTPS endpoint. The automated suite never invokes the separate live test.

## Surkhet diagnostics and offline evaluation

The original country-to-district lookup depends on name tags. For Surkhet the query uses [administrative relation 4586369](https://www.openstreetmap.org/relation/4586369) directly through [Overpass area 3604586369](https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL#By_area_(area)). The public manual test uses a single encoded GET. Contracted endpoints still receive POST. The query retains its six-second execution budget and the client retains an eight-second overall deadline. A client timeout before headers cannot establish server-side query execution or failure. The live script is excluded from automated tests.

For an offline comparison, download the [Geofabrik Nepal .osm.pbf extract](https://download.geofabrik.de/asia/nepal.html) outside the project and check its published checksum. After compiling the TypeScript sources, use a separate Python environment with osmium 4.4.0 and shapely 2.2.0. From the repository root run the following in Bash.

```bash
set -o pipefail
OSMIUM_POOL_THREADS=2 OPENBLAS_NUM_THREADS=1 python3 tests/surkhet-offline.py /path/to/nepal.osm.pbf | node tests/surkhet-report.js
```

The script reads local data only. It reconstructs and checks the district polygon, filters named accommodation nodes by containment and projects at most ten features into the existing normalizer. It omits phone, email and website tags. It excludes ways and relations as properties, so the sample is incomplete and ordered by map file order. It never creates leads. For repeated use, preprocess a verified extract periodically and retain a compact attributed regional file instead of scanning the national dataset on each search. Respect ODbL terms and review results before any use.

## Phase 2.2 · Offline Surkhet dataset (Geofabrik)

Searches for the `geofabrik-nepal` provider read a preprocessed, versioned table in PostgreSQL. They make no network request and use no Overpass quota. The provider stays hidden until a version is activated. While the active version is district-scoped, searches outside Surkhet are rejected instead of returning an empty result.

1. Download the [Nepal extract](https://download.geofabrik.de/asia/nepal.html) to a disk path outside the repository, then compare it with the published `nepal-latest.osm.pbf.md5`. Do not use tmpfs: it counts against memory.
2. Preprocess in bounded memory. `geo/surkhet.py` streams the file with ID and tag filters and never builds a national node index. Node lookups are batched to at most 128 distinct 2^22-ID ranges, because osmium's `IdFilter` bitmap allocates 512 KiB per range. Unbatched, 9,334 scattered way-node IDs exceeded 1.3 GiB.

```bash
OSMIUM_POOL_THREADS=2 OPENBLAS_NUM_THREADS=1 python geo/surkhet.py /data/nepal-latest.osm.pbf /data/surkhet --md5 <published md5>
```

   Output: `surkhet-boundary.geojson` holds the district and its 9 municipalities, with relation versions, way IDs and the source SHA-256. `surkhet-properties.ndjson` and `surkhet-manifest.json` hold counts, timing and peak RSS. The script checks admin levels and names, the Birendranagar headquarters point, municipality containment and full district coverage. The municipality crosswalk is `geo/surkhet-municipalities.tsv`. OSM spells Chaukune as "Chaukure", and that spelling is recorded there explicitly.
3. Load: `DATABASE_URL=… python geo/load.py /data/surkhet --dry-run`, then run it again without `--dry-run`. The version ID is the SHA-256 of the source hash and the output file hashes. Earlier versions stay in place, and activation only moves `geo_active`, recorded in `geo_history`. Loading a changed file is refused if its manifest hash does not match.
4. Review in Discover: choose "OpenStreetMap offline · Surkhet", then Karnali Pradesh → Surkhet. Each stored search shows its source, snapshot date, version and whether that version is still current. Earlier Overpass samples and older snapshots are labelled as such and are not opened automatically. Nothing is imported until a reviewer selects rows. Phone, email and website tags are never stored.

Measured on the 2026-12-20 snapshot (415,541,473 bytes), Linux, osmium 4.4.0, in a 768 MiB cgroup with swap disabled: 75 s wall clock, 370 MiB peak RSS, 82 properties (28 Hotel, 3 Guesthouse, 33 Restaurant, 18 Cafe). Rerunning produced identical output. See `PHASE-2.2-PROGRESS.md` for the run log. Limitations: only named nodes and closed ways are included, not multipolygon relations. Dining categories appear only for this provider. Map data is unverified and coverage is sparse outside Birendranagar. `geo/update.py` (national indexing) remains unimplemented.

End-to-end check (disposable services, Chrome): `npm run build`, then `GEO_PYTHON=… PLAYWRIGHT_DIR=… bash tests/surkhet-e2e.sh /data/surkhet`.
