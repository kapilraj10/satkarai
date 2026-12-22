"""Load one verified geo/district.py output directory as an immutable district dataset.

  python geo/load.py OUT_DIR            load (or reuse) the version and activate it
  python geo/load.py OUT_DIR --dry-run  validate files and database mapping, then roll back

The version id is the SHA-256 of the source PBF hash plus the output file hashes,
so the same snapshot processed the same way always yields the same version.
Earlier versions stay in place; activation only moves the district's pointer in
geo_district_active and is recorded in geo_history with the preprocessing measurements.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time

import psycopg
from psycopg.rows import tuple_row
from psycopg.types.json import Jsonb

LOCK = 71823  # shared with geo/update.py and the research worker
CATEGORIES = {"Hotel", "Resort", "Guesthouse", "Homestay", "Lodge", "Restaurant", "Cafe"}


def q(db, sql, args=None):
    """Execute with tuple rows, whatever row factory the caller's connection uses."""
    return db.cursor(row_factory=tuple_row).execute(sql, args)


def read(out):
    manifests = sorted(out.glob("*-manifest.json"))
    if len(manifests) != 1:
        raise ValueError(f"Expected one *-manifest.json in {out}")
    manifest = json.loads(manifests[0].read_text())
    names = sorted(manifest["files"])
    boundary = next(n for n in names if n.endswith("-boundary.geojson"))
    props = next(n for n in names if n.endswith("-properties.ndjson"))
    texts = {name: (out / name).read_text() for name in (boundary, props)}
    for name, text in texts.items():
        if hashlib.sha256(text.encode()).hexdigest() != manifest["files"][name]:
            raise ValueError(f"{name} does not match its manifest hash")
    boundaries = json.loads(texts[boundary])["features"]
    rows = [json.loads(line) for line in texts[props].splitlines()]
    if len(rows) != manifest["results"]:
        raise ValueError("Property count differs from manifest")
    for r in rows:
        if r["category"] not in CATEGORIES or r["osm_type"] not in {"node", "way"}:
            raise ValueError(f"Unexpected row {r['osm_type']}/{r['osm_id']}")
    # Same order as Phase 2.2 (boundary, properties) so existing version ids are stable.
    version = hashlib.sha256(json.dumps(
        [manifest["sha256"], [manifest["files"][boundary], manifest["files"][props]]]).encode()).hexdigest()
    return manifest, boundaries, rows, version


def load(db, manifest, boundaries, rows, version):
    district = next(f["properties"] for f in boundaries if f["properties"]["admin_level"] == "6")
    name = manifest["district"]
    locations = {m: (i, p) for i, m, p in q(db, 
        "SELECT id,municipality,province FROM locations WHERE district=%s", (name,))}
    munis = [f for f in boundaries if f["properties"]["admin_level"] == "7"]
    names = {f["properties"]["name"] for f in munis}
    if names != locations.keys():
        raise ValueError(f"Boundary names {sorted(names)} differ from locations {sorted(locations)}")
    province = next(iter(locations.values()))[1]
    q(db, """INSERT INTO geo_versions(hash,md5,source_url,snapshot,metrics)
                  VALUES (%s,%s,%s,%s,%s)""",
               (version, manifest["md5"], manifest["source_url"], manifest["snapshot"], Jsonb({
                   "scope": "district", "district": name, "province": province,
                   "district_relation": district["id"],
                   "pbf_sha256": manifest["sha256"], "pbf_bytes": manifest["pbf_bytes"],
                   "files": manifest["files"], "properties": len(rows),
                   "categories": manifest.get("categories", sorted(CATEGORIES)),
                   "truncated": manifest.get("truncated", False), "found": manifest.get("found", len(rows)),
                   "by_category": manifest["by_category"], "attribution": manifest["attribution"],
                   "preprocess_seconds": manifest["seconds"],
                   "preprocess_peak_rss_mib": manifest["peak_rss_mib"],
               })))
    with db.cursor(row_factory=tuple_row) as cur:
        for f in munis:
            p = f["properties"]
            x, y, right, top = p["bounds"]
            cur.execute("""INSERT INTO geo_boundaries(version,location_id,relation,district_relation,geometry,extent)
                           VALUES (%s,%s,%s,%s,%s,%s)""",
                        (version, locations[p["name"]][0], p["id"], district["id"],
                         Jsonb({"geometry": f["geometry"], "osm_name": p["osm_name"],
                                "relation_version": p["version"]}),
                         f"({x},{y}),({right},{top})"))
        with cur.copy("""COPY geo_properties(version,location_id,osm_type,osm_id,name,address,
                         category,longitude,latitude) FROM STDIN""") as stream:
            for r in rows:
                stream.write_row((version, locations[r["municipality"]][0], r["osm_type"], r["osm_id"],
                                  r["name"], r["address"], r["category"], r["longitude"], r["latitude"]))
    loaded = q(db, "SELECT count(*) FROM geo_properties WHERE version=%s", (version,)).fetchone()[0]
    if loaded != len(rows):
        raise ValueError(f"Loaded {loaded} of {len(rows)} properties")
    q(db, "ANALYZE geo_properties")


def changes(db, old, new):
    keys = "(a.name,a.category,a.address,a.longitude,a.latitude,a.location_id)"
    result = q(db, f"""
        SELECT count(*) FILTER (WHERE a.osm_id IS NULL), count(*) FILTER (WHERE b.osm_id IS NULL),
               count(*) FILTER (WHERE a.osm_id IS NOT NULL AND b.osm_id IS NOT NULL
                                AND {keys} IS DISTINCT FROM {keys.replace('a.', 'b.')})
        FROM (SELECT * FROM geo_properties WHERE version=%s) a
        FULL JOIN (SELECT * FROM geo_properties WHERE version=%s) b USING(osm_type,osm_id)""",
                       (old, new)).fetchone()
    return dict(zip(["added", "removed", "changed"], result))


def activate(db, out, dry_run=False, locked=False):
    """Load and activate; returns the summary. Caller may already hold LOCK (worker)."""
    start = time.monotonic()
    manifest, boundaries, rows, version = read(out)
    if not locked and not q(db, "SELECT pg_try_advisory_lock(%s)", (LOCK,)).fetchone()[0]:
        raise RuntimeError("Another map update is active")
    try:
        with db.transaction():
            district = manifest["district"]
            current = q(db, "SELECT version FROM geo_district_active WHERE district=%s",
                                 (district,)).fetchone()
            old = current[0] if current else None
            known = q(db, "SELECT 1 FROM geo_versions WHERE hash=%s", (version,)).fetchone()
            if not known:
                load(db, manifest, boundaries, rows, version)
            status = "unchanged" if old == version else ("reactivated" if known else "activated")
            detail = {"scope": "district:" + district, "properties": len(rows),
                      **changes(db, old, version), "seconds": round(time.monotonic() - start, 2)}
            if dry_run:
                status = "dry-run"
                raise psycopg.Rollback()
            q(db, """INSERT INTO geo_district_active(district,version) VALUES (%s,%s)
                          ON CONFLICT(district) DO UPDATE SET version=excluded.version,
                          activated_at=CASE WHEN geo_district_active.version=excluded.version
                          THEN geo_district_active.activated_at ELSE now() END""", (district, version))
            q(db, """INSERT INTO geo_history(operation,previous,version,status,finished,detail)
                          VALUES ('load-district',%s,%s,%s,now(),%s)""",
                       (old, version, status, Jsonb(detail)))
        # Reached for both commit and dry-run rollback (psycopg.Rollback exits the block quietly).
        return {"status": status, "version": version, "previous": old, "district": district, **detail}
    finally:
        if not locked:
            q(db, "SELECT pg_advisory_unlock(%s)", (LOCK,))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
            print(json.dumps(activate(conn, args.out, args.dry_run)))
    except (ValueError, RuntimeError) as exc:
        sys.exit(f"geo load failed: {exc}")
