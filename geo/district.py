"""Bounded preprocessing of one Nepal district from a verified Geofabrik extract.

Streams the PBF several times with ID or tag filters. No pass builds a national
node location index: only boundary nodes, nodes of named candidate ways and
tagged candidate nodes are kept. Writes three auditable files (SLUG = district
name, lower case):

  SLUG-boundary.geojson   district + municipality polygons with relation provenance
  SLUG-properties.ndjson  one normalized property per line, sorted by OSM id
  SLUG-manifest.json      source hashes, snapshot, counts, timing and peak RSS

Usage:
  python geo/district.py NEPAL.osm.pbf OUT_DIR --district Kaski [--md5 MD5]
  python geo/district.py NEPAL.osm.pbf OUT_DIR --crosswalk district.json

--crosswalk is what the research worker passes (built from geo_crosswalk in the
database, so admin-approved names are included). Without it the district is read
from geo/nepal-crosswalk.tsv and must contain no unreviewed name mismatches.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import resource
import sys
import time

import osmium as osm
import shapely as shp
from shapely.geometry import mapping
from shapely.prepared import prep

sys.path.insert(0, str(Path(__file__).resolve().parent))
from crosswalk import similar  # noqa: E402
from extract import KINDS, fields, geometry  # noqa: E402

SOURCE = "https://download.geofabrik.de/asia/nepal-latest.osm.pbf"


def peak_mib():
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)


def hashes(path):
    md5, sha = hashlib.md5(usedforsecurity=False), hashlib.sha256()
    with path.open("rb") as f:
        while block := f.read(1 << 20):
            md5.update(block)
            sha.update(block)
    return md5.hexdigest(), sha.hexdigest()


def by_id(path, kind, ids):
    return osm.FileProcessor(str(path), kind).with_filter(osm.filter.IdFilter(list(ids)))


# osmium's IdFilter keeps a dense bitmap: every distinct 2**22-ID range touched
# allocates a 512 KiB block. Nepal node IDs reach 1.45e10, so 9,334 scattered
# way-node IDs exceeded 1.3 GiB in one filter. Lookups are chunked so that each
# pass touches at most RANGES blocks (RANGES * 512 KiB = 64 MiB of bitmap).
RANGE_BITS = 22
RANGES = 128


def batches(ids):
    batch, ranges = [], set()
    for i in sorted(ids):
        r = i >> RANGE_BITS
        if r not in ranges and len(ranges) == RANGES:
            yield batch
            batch, ranges = [], set()
        batch.append(i)
        ranges.add(r)
    if batch:
        yield batch


def locate(path, ids, stats):
    found = {}
    for batch in batches(ids):
        stats["node_lookup_passes"] += 1
        found.update((n.id, (n.lon, n.lat)) for n in by_id(path, osm.osm.NODE, batch))
    return found


TAGS = {"name", "name:en", "name:ne", "admin_level", "boundary", "wikidata", "ref"}
CATEGORIES = sorted(set(KINDS.values()))


def from_tsv(district, path=Path(__file__).with_name("nepal-crosswalk.tsv")):
    """Crosswalk for one district from the repository TSV (no admin approvals)."""
    rows = [line.split("\t") for line in path.read_text().splitlines()
            if line and not line.startswith("#")]
    rows = [r for r in rows if r[1] == district]
    if not rows:
        raise ValueError(f"{district} has no crosswalk entries")
    if any(r[6] == "review" for r in rows):
        raise ValueError(f"{district} has municipality names awaiting review")
    return {"province": rows[0][0], "district": district, "relation": int(rows[0][2]),
            "municipalities": [{"name": r[3], "relation": int(r[4]), "osm_name": r[5] or r[3]}
                               for r in rows]}


def matches(expected, tags):
    return expected in (tags.get("name:en"), tags.get("name"))


def boundary(path, cw, log, stats):
    """District and municipality polygons with provenance, from ID-filtered passes."""
    RELATION, NAME = cw["relation"], cw["district"]
    munis = {m["relation"]: (m["name"], m["osm_name"]) for m in cw["municipalities"]}
    if len(munis) != len(cw["municipalities"]) or not munis:
        raise ValueError("Duplicate or empty municipality relations")
    relations = {}
    for r in by_id(path, osm.osm.RELATION, [RELATION, *munis]):
        tags = dict(r.tags)
        level = "6" if r.id == RELATION else "7"
        if r.id == RELATION:
            # District tags vary in spelling (Sindhupalchowk, "Darchula District (Nepal)").
            expected = tags.get("name:en") or tags.get("name")
            if not similar(NAME, expected, 0.8):
                raise ValueError(f"Relation {r.id} is not named {NAME}: {expected}")
            location = NAME
        else:
            location, expected = munis[r.id]
        if (tags.get("boundary"), tags.get("admin_level")) != ("administrative", level):
            raise ValueError(f"Relation {r.id} is not an admin_level {level} boundary")
        if not matches(expected, tags):
            raise ValueError(f"Relation {r.id} is not named {expected}: {tags.get('name:en')}")
        relations[r.id] = {
            "id": r.id, "version": r.version, "name": location, "osm_name": expected,
            "admin_level": level,
            "tags": {k: tags[k] for k in sorted(tags) if k in TAGS},
            "parts": [(m.ref, m.role or "outer") for m in r.members
                      if m.type == "w" and m.role in {"", "outer", "inner"}]}
    missing = {RELATION, *munis} - relations.keys()
    if missing:
        raise ValueError(f"Relations missing from extract {sorted(missing)}")
    log("relations", relations=len(relations), peak=peak_mib())
    wanted = {w for r in relations.values() for w, _ in r["parts"]}
    ways = {w.id: [n.ref for n in w.nodes] for w in by_id(path, osm.osm.WAY, wanted)}
    if ways.keys() != wanted:
        raise ValueError(f"Missing boundary ways {sorted(wanted - ways.keys())[:20]}")
    log("boundary ways", ways=len(ways), peak=peak_mib())
    refs = {n for ns in ways.values() for n in ns}
    nodes = locate(path, refs, stats)
    if nodes.keys() != refs:
        raise ValueError(f"Missing boundary nodes {len(refs - nodes.keys())}")
    log("boundary nodes", nodes=len(nodes), peak=peak_mib())
    shapes = {}
    for rid, rel in relations.items():
        parts = rel.pop("parts")
        shape = geometry(parts, ways, nodes)
        rel.update(ways=len(parts), outer=sum(r == "outer" for _, r in parts),
                   inner=sum(r == "inner" for _, r in parts), bounds=list(shape.bounds),
                   area_deg2=round(shape.area, 6), way_ids=sorted(w for w, _ in parts))
        shapes[rid] = shape
    district = shapes[RELATION]
    if cw.get("check_point"):
        # Optional fixed sanity point, e.g. a district headquarters.
        name, lon, lat = cw["check_point"]
        if not district.contains(shp.Point(lon, lat)):
            raise ValueError(f"Boundary does not contain {name}")
        if not shapes[next(r for r, n in munis.items() if n[0] == name)].contains(shp.Point(lon, lat)):
            raise ValueError(f"{name} municipality does not contain its check point")
    # Municipalities must tile the district: each inside it, jointly covering it.
    for rid in munis:
        outside = shapes[rid].difference(district).area / shapes[rid].area
        if outside > 0.001:
            raise ValueError(f"Municipality {rid} extends {outside:.2%} outside district")
    union = shp.union_all([shapes[r] for r in munis])
    gap = district.symmetric_difference(union).area / district.area
    if gap > 0.001:
        raise ValueError(f"Municipalities differ from district by {gap:.3%}")
    relations[RELATION].update(nodes=len(refs), municipality_coverage_gap=round(gap, 8))
    return shapes, relations, set(ways)


def properties(path, RELATION, shapes, relations, boundary_ways, stats, log):
    shape = shapes[RELATION]
    inside = prep(shape)
    minx, miny, maxx, maxy = shape.bounds
    munis = [(relations[r]["name"], prep(s)) for r, s in sorted(shapes.items()) if r != RELATION]

    def place(lon, lat):
        point = shp.Point(lon, lat)
        hits = [name for name, s in munis if s.covers(point)]
        if len(hits) != 1:
            stats["ambiguous_municipality"] += 1
        return hits[0] if hits else None
    tag_filter = osm.filter.TagFilter(*KINDS)

    PAD = 0.05

    def ns_near(c):
        return c is not None and minx - PAD <= c[0] <= maxx + PAD and miny - PAD <= c[1] <= maxy + PAD

    def keep(lon, lat):
        return minx <= lon <= maxx and miny <= lat <= maxy and inside.contains(shp.Point(lon, lat))

    for n in osm.FileProcessor(str(path), osm.osm.NODE).with_filter(tag_filter):
        stats["tagged_nodes_scanned"] += 1
        data = fields(n.tags)
        if not data:
            continue
        if keep(n.lon, n.lat):
            stats["node"] += 1
            yield ("node", n.id, *data, n.lon, n.lat, place(n.lon, n.lat))
    log("tagged nodes", peak=peak_mib())

    candidates = {}
    for w in osm.FileProcessor(str(path), osm.osm.WAY).with_filter(tag_filter):
        stats["tagged_ways_scanned"] += 1
        data = fields(w.tags)
        if data and w.id not in boundary_ways and w.is_closed() and len(w.nodes) >= 4:
            candidates[w.id] = (data, [n.ref for n in w.nodes])
        elif data:
            stats["skipped_open_ways"] += 1
    log("tagged ways", candidates=len(candidates), peak=peak_mib())
    # Stage 1: one node per candidate way. Accommodation outlines are far smaller
    # than PAD (~5.5 km), so a way whose first node is outside the padded bbox
    # cannot have a representative point inside the district.
    first = locate(path, {ns[0] for _, ns in candidates.values()}, stats)
    near = {w: v for w, v in candidates.items() if ns_near(first.get(v[1][0]))}
    stats["ways_outside_bbox"] = len(candidates) - len(near)
    refs = {n for _, ns in near.values() for n in ns}
    coords = locate(path, refs, stats)
    log("way nodes", near=len(near), nodes=len(coords), peak=peak_mib())
    candidates = near
    for wid, (data, ns) in candidates.items():
        try:
            poly = shp.Polygon([coords[n] for n in ns])
        except KeyError:
            stats["invalid_properties"] += 1
            continue
        if poly.is_empty or not poly.is_valid:
            stats["invalid_properties"] += 1
            continue
        point = poly.representative_point()
        if keep(point.x, point.y):
            stats["way"] += 1
            yield ("way", wid, *data, point.x, point.y, place(point.x, point.y))
    stats["relations_not_supported"] = 1


def run(pbf, out, cw, md5_expected=None, categories=None, max_results=None, source_url=SOURCE):
    start = time.monotonic()
    events = []
    RELATION, NAME = cw["relation"], cw["district"]
    slug = NAME.lower().replace(" ", "-")
    categories = sorted(categories or CATEGORIES)
    if set(categories) - set(CATEGORIES):
        raise ValueError(f"Unknown categories {sorted(set(categories) - set(CATEGORIES))}")

    def log(step, **extra):
        entry = {"step": step, "seconds": round(time.monotonic() - start, 2), **extra}
        events.append(entry)
        print(json.dumps(entry), file=sys.stderr, flush=True)

    md5, sha = hashes(pbf)
    if md5_expected and md5 != md5_expected:
        raise SystemExit(f"MD5 mismatch: file {md5}, published {md5_expected}")
    with osm.io.Reader(str(pbf), osm.osm.NOTHING) as reader:
        snapshot = reader.header().get("osmosis_replication_timestamp")
    log("verified", md5=md5, sha256=sha, snapshot=snapshot, peak=peak_mib())

    stats = Counter()
    shapes, relations, boundary_ways = boundary(pbf, cw, log, stats)
    rows = sorted(properties(pbf, RELATION, shapes, relations, boundary_ways, stats, log),
                  key=lambda r: (r[0], r[1]))
    if any(r[-1] is None for r in rows):
        raise ValueError("Property outside every municipality")
    found = len(rows)
    rows = [r for r in rows if r[4] in categories]
    truncated = max_results is not None and len(rows) > max_results
    rows = rows[:max_results] if truncated else rows

    out.mkdir(parents=True, exist_ok=True)
    attribution = "© OpenStreetMap contributors, ODbL 1.0, via Geofabrik"
    features = [{"type": "Feature", "geometry": mapping(shapes[rid]),
                 "properties": {**relations[rid], "source_sha256": sha, "snapshot": snapshot,
                                "attribution": attribution}}
                for rid in [RELATION, *sorted(r for r in shapes if r != RELATION)]]
    files = {
        f"{slug}-boundary.geojson": json.dumps({"type": "FeatureCollection", "features": features},
                                               separators=(",", ":"), ensure_ascii=False) + "\n",
        f"{slug}-properties.ndjson": "".join(json.dumps({
            "osm_type": kind, "osm_id": oid, "name": name, "address": address, "category": category,
            "longitude": round(lon, 7), "latitude": round(lat, 7), "municipality": muni,
        }, ensure_ascii=False) + "\n" for kind, oid, name, address, category, lon, lat, muni in rows),
    }
    for name, text in files.items():
        (out / name).write_text(text)
    manifest = {
        "district": NAME, "province": cw.get("province"), "relation": RELATION, "slug": slug,
        "source_url": source_url, "md5": md5, "sha256": sha,
        "pbf_bytes": pbf.stat().st_size, "snapshot": snapshot, "attribution": attribution,
        "categories": categories, "max_results": max_results, "found": found,
        "truncated": truncated,
        "boundaries": [{k: v for k, v in relations[r].items() if k != "way_ids"}
                       for r in [RELATION, *sorted(r for r in shapes if r != RELATION)]],
        "files": {n: hashlib.sha256(t.encode()).hexdigest() for n, t in files.items()},
        "results": len(rows), "by_category": dict(sorted(Counter(r[4] for r in rows).items())),
        "by_municipality": dict(sorted(Counter(r[7] for r in rows).items())),
        "stats": dict(sorted(stats.items())), "events": events,
        "seconds": round(time.monotonic() - start, 2), "peak_rss_mib": peak_mib(),
    }
    (out / f"{slug}-manifest.json").write_text(json.dumps(manifest, indent=1) + "\n")
    print(json.dumps({k: manifest[k] for k in ("district", "results", "by_category", "seconds",
                                                "peak_rss_mib")}))
    return manifest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pbf", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--district", help="District name as in the locations table")
    parser.add_argument("--crosswalk", type=Path, help="JSON crosswalk written by the worker")
    parser.add_argument("--md5", help="Published Geofabrik MD5 to enforce")
    parser.add_argument("--categories", help="Comma-separated subset of " + ",".join(CATEGORIES))
    parser.add_argument("--max-results", type=int)
    parser.add_argument("--source-url", default=SOURCE, help="Recorded provenance of the PBF")
    args = parser.parse_args()
    if bool(args.district) == bool(args.crosswalk):
        parser.error("give exactly one of --district or --crosswalk")
    cw = json.loads(args.crosswalk.read_text()) if args.crosswalk else from_tsv(args.district)
    run(args.pbf, args.out, cw, args.md5,
        args.categories.split(",") if args.categories else None, args.max_results, args.source_url)


if __name__ == "__main__":
    main()
