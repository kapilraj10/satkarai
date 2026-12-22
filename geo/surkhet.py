"""Surkhet preprocessing (Phase 2.2 milestone 1). Thin wrapper over geo/district.py.

Uses the audited geo/surkhet-municipalities.tsv crosswalk and the Birendranagar
headquarters check. Output is byte-identical to the milestone-1 run
(properties sha256 f88243b4…, dataset version ba4d039b1cde…).

Usage: python geo/surkhet.py NEPAL.osm.pbf OUT_DIR [--md5 PUBLISHED_MD5]
"""
import argparse
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from district import RANGE_BITS, RANGES, batches, matches, run  # noqa: E402,F401

RELATION = 4586369
# Birendranagar bazaar, the district headquarters: a fixed sanity point.
HEADQUARTERS = (81.62, 28.60)


def municipalities():
    """{relation: (location municipality, exact OSM name)} from the audited TSV."""
    rows = [line.split("\t") for line in
            Path(__file__).with_name("surkhet-municipalities.tsv").read_text().splitlines()
            if line and not line.startswith("#")]
    return {int(row[1]): (row[0], row[2] if len(row) > 2 else row[0]) for row in rows}


def crosswalk():
    munis = municipalities()
    if len(munis) != 9:
        raise ValueError("Expected 9 Surkhet municipalities")
    return {"province": "Karnali Pradesh", "district": "Surkhet", "relation": RELATION,
            "check_point": ["Birendranagar", *HEADQUARTERS],
            "municipalities": [{"name": n, "relation": r, "osm_name": o}
                               for r, (n, o) in munis.items()]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("pbf", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--md5", help="Published Geofabrik MD5 to enforce")
    args = parser.parse_args()
    run(args.pbf, args.out, crosswalk(), args.md5)
