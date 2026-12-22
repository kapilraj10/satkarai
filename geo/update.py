"""One maintenance command for download, indexing, activation and rollback."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import resource
import time

import osmium
import psycopg
from psycopg.types.json import Jsonb

from download import URL, acquire, checksum

LOCK = 71823


def crosswalk(db):
    locations = {(d, m): i for i, d, m in db.execute("SELECT id,district,municipality FROM locations")}
    items = [(int(d),m,int(r),int(parent)) for d,m,r,parent in (line.split("\t") for line in Path(__file__).with_name("boundaries.tsv").read_text().splitlines() if line)]
    mapping = {key: (locations[d, m], district) for d, m, key, district in items}
    if len(mapping) != 753 or len({i for i, _ in mapping.values()}) != 753 or len({d for _, d in mapping.values()}) != 77:
        raise ValueError("Incomplete administrative mapping")
    return mapping


def snapshot_time(path):
    with osmium.io.Reader(str(path), osmium.osm.NOTHING) as reader:
        return datetime.fromisoformat(reader.header().get("osmosis_replication_timestamp"))


def changes(db, old, new):
    result = db.execute("""
        SELECT count(*) FILTER (WHERE a.osm_id IS NULL),
               count(*) FILTER (WHERE b.osm_id IS NULL),
               count(*) FILTER (WHERE a.osm_id IS NOT NULL AND b.osm_id IS NOT NULL AND
               (a.name,a.category,a.address,a.longitude,a.latitude,a.location_id) IS DISTINCT FROM
               (b.name,b.category,b.address,b.longitude,b.latitude,b.location_id))
        FROM (SELECT * FROM geo_properties WHERE version=%s) a
        FULL JOIN (SELECT * FROM geo_properties WHERE version=%s) b USING(osm_type,osm_id)
    """, (old, new)).fetchone()
    return dict(zip(["added", "removed", "changed"], result))


def load(db, version, md5, path, stamp):
    # National indexing is not implemented: extract.build and boundaries.tsv do
    # not exist yet, and an unbounded national pass exceeded the 1.28 GiB limit.
    # Use geo/surkhet.py + geo/load.py for the district-scoped pipeline.
    from extract import build
    borders, rows, stats = build(path, crosswalk(db))
    db.execute("INSERT INTO geo_versions(hash,md5,source_url,snapshot) VALUES (%s,%s,%s,%s)",
               (version, md5, URL, stamp))
    with db.cursor() as cur:
        with cur.copy("COPY geo_boundaries FROM STDIN") as stream:
            for loc, rel, district, (x, y, right, top) in borders:
                stream.write_row((version, loc, rel, district, f"({x},{y}),({right},{top})"))
        with cur.copy("""COPY geo_properties(version,location_id,osm_type,osm_id,name,address,
                       category,longitude,latitude) FROM STDIN""") as stream:
            for row in rows:
                stream.write_row((version, *row))
    coverage = db.execute("""SELECT count(DISTINCT province),count(DISTINCT district),count(*)
          FROM geo_properties p JOIN locations l ON l.id=p.location_id WHERE version=%s""", (version,)).fetchone()
    if coverage[0] != 7 or coverage[1] < 70 or coverage[2] < 1000:
        raise ValueError(f"Insufficient coverage {coverage}")
    stats.update(properties=coverage[2], districts=coverage[1], bytes=path.stat().st_size)
    db.execute("UPDATE geo_versions SET metrics=%s WHERE hash=%s", (Jsonb(dict(stats)), version))
    db.execute("ANALYZE geo_properties")
    return dict(stats)


def activate(db, version):
    db.execute("""INSERT INTO geo_active(version) VALUES (%s)
               ON CONFLICT(singleton) DO UPDATE SET version=excluded.version""", (version,))


def update(db, cache, rollback=None):
    start = time.monotonic()
    if not db.execute("SELECT pg_try_advisory_lock(%s)", (LOCK,)).fetchone()[0]:
        raise RuntimeError("Another update is active")
    try:
        db.execute("UPDATE geo_history SET status='interrupted',finished=now() WHERE status='running'")
        current = db.execute("SELECT version FROM geo_active").fetchone()
        old = current[0] if current else None
        job = db.execute("""INSERT INTO geo_history(operation,previous,status)
                          VALUES (%s,%s,'running') RETURNING id""", ("rollback" if rollback else "update",old)).fetchone()[0]
        metrics = {}
        status = "activated"
        try:
            if rollback:
                version = rollback
                if not db.execute("SELECT 1 FROM geo_versions WHERE hash=%s", (version,)).fetchone():
                    raise ValueError("Unknown version")
            else:
                md5 = checksum()
                known = db.execute("SELECT hash FROM geo_versions WHERE md5=%s", (md5,)).fetchone()
                if known:
                    version = known[0]
                    status = "unchanged" if version == old else "already-indexed"
                else:
                    path, version = acquire(cache, md5)
                    stamp = snapshot_time(path)
                    if db.execute("SELECT 1 FROM geo_versions WHERE snapshot >= %s", (stamp,)).fetchone():
                        raise ValueError("Non-increasing PBF timestamp")
            with db.transaction():
                if status == "activated":
                    if not rollback:
                        metrics = load(db, version, md5, path, stamp)
                    metrics.update(changes(db, old, version))
                    activate(db, version)
                metrics.update(seconds=round(time.monotonic()-start, 2),
                               peak_kib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                               cpu_seconds=round(time.process_time(), 2))
                db.execute("""UPDATE geo_history SET version=%s,finished=now(),status=%s,detail=%s
                              WHERE id=%s""", (version,status,Jsonb(metrics),job))
        except Exception as exc:
            db.execute("UPDATE geo_history SET status='failed',finished=now(),detail=%s WHERE id=%s",
                       (Jsonb({"error":type(exc).__name__}),job))
            raise
        print(json.dumps(dict(status=status,version=version,**metrics)))
        if not rollback and status == "activated":
            for prior in cache.glob("[0-9a-f]"*32 + ".osm.pbf"):
                if prior != path:
                    prior.unlink()
    finally:
        db.execute("SELECT pg_advisory_unlock(%s)", (LOCK,))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rollback", metavar="SHA256")
    args = parser.parse_args()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        update(conn, Path(os.environ.get("GEO_CACHE","/cache")), args.rollback)
