"""Write a SYNTHETIC .osm.pbf for worker tests. Not real map data.

District "Manang" (relation ids reused from geo/nepal-crosswalk.tsv so the seeded
crosswalk applies) with fabricated rectangular municipalities and fabricated
"Synthetic ..." properties. Usage: python make_pbf.py CACHE_DIR [--timestamp ISO]
Prints the file path, named <md5>.osm.pbf as the research worker expects.
"""
import argparse
import hashlib
from pathlib import Path

import osmium
from osmium.osm.mutable import Node, Relation, Way

DISTRICT = 4588152
MUNIS = [(10516305, "Chame"), (10516302, "Neshyang"), (10516303, "Narphu"), (10516304, "Nashong")]
X0, Y0, W, H = 84.0, 28.5, 0.1, 0.2


def build(path, stamp):
    header = osmium.io.Header()
    header.set("osmosis_replication_timestamp", stamp)
    nodes, ways, rels = [], [], []
    grid = {}

    def corner(i, top):
        key = (i, top)
        if key not in grid:
            grid[key] = 1000 + len(grid)
            nodes.append(Node(id=grid[key], location=(X0 + i * W, Y0 + top * H)))
        return grid[key]

    n = len(MUNIS)
    district_ring = [corner(i, 0) for i in range(n + 1)] + [corner(i, 1) for i in range(n, -1, -1)]
    district_ring.append(district_ring[0])
    ways.append(Way(id=500, nodes=district_ring))
    for i, (rel, name) in enumerate(MUNIS):
        ring = [corner(i, 0), corner(i + 1, 0), corner(i + 1, 1), corner(i, 1), corner(i, 0)]
        ways.append(Way(id=501 + i, nodes=ring))
        rels.append(Relation(id=rel, members=[("w", 501 + i, "outer")], tags={
            "type": "boundary", "boundary": "administrative", "admin_level": "7", "name": name}))
    rels.append(Relation(id=DISTRICT, members=[("w", 500, "outer")], tags={
        "type": "boundary", "boundary": "administrative", "admin_level": "6", "name": "Manang District"}))

    def place(i, fx, fy):
        return (X0 + (i + fx) * W, Y0 + fy * H)

    tagged = [
        (1, place(0, 0.5, 0.5), {"tourism": "hotel", "name": "Synthetic Chame Hotel", "addr:street": "Fixture Road"}),
        (2, place(2, 0.3, 0.3), {"tourism": "guest_house", "name": "Synthetic Twin Lodge", "addr:street": "Fixture Lane"}),
        (3, place(2, 0.6, 0.3), {"tourism": "guest_house", "name": "Synthetic Twin Lodge", "addr:street": "Fixture Lane"}),
        (4, place(1, 0.5, 0.8), {"amenity": "cafe", "name": "Synthetic Cafe", "phone": "+977000000"}),
        (5, place(1, 0.5, 0.2), {"tourism": "hotel", "name": "Synthetic Private", "access": "private"}),
        (6, place(0, 0.2, 0.2), {"tourism": "hotel"}),
        (7, (X0 + n * W + 0.05, Y0 + 0.1), {"tourism": "hotel", "name": "Synthetic Outside Hotel"}),
    ]
    for oid, loc, tags in tagged:
        nodes.append(Node(id=9_000_000_000 + oid, location=loc, tags=tags))
    # A closed building way tagged as a homestay inside municipality 4.
    sq = [place(3, 0.4, 0.4), place(3, 0.6, 0.4), place(3, 0.6, 0.6), place(3, 0.4, 0.6)]
    ids = [12_000_000_000 + k for k in range(4)]
    nodes += [Node(id=i, location=loc) for i, loc in zip(ids, sq)]
    ways.append(Way(id=777, nodes=ids + ids[:1], tags={"tourism": "homestay", "name": "Synthetic Homestay"}))

    tmp = path.with_suffix(".tmp.pbf")
    tmp.unlink(missing_ok=True)
    w = osmium.SimpleWriter(str(tmp), 4 << 20, header)
    for item in sorted(nodes, key=lambda x: x.id):
        w.add_node(item)
    for item in sorted(ways, key=lambda x: x.id):
        w.add_way(item)
    for item in sorted(rels, key=lambda x: x.id):
        w.add_relation(item)
    w.close()
    md5 = hashlib.md5(tmp.read_bytes(), usedforsecurity=False).hexdigest()
    final = path / f"{md5}.osm.pbf" if path.is_dir() else path
    tmp.rename(final)
    return final


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("cache", type=Path)
    parser.add_argument("--timestamp", default="2026-12-20T21:21:20Z")
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    print(build(args.cache, args.timestamp))
