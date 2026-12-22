"""Local Geofabrik feasibility check. Read-only PBF, no network or DB writes."""
import json
import sys

import osmium
from shapely.geometry import LineString, Point
from shapely.ops import polygonize_full, unary_union
from shapely.prepared import prep

PBF = sys.argv[1]
RELATION = 4586369
CATEGORIES = {"hotel", "resort", "guest_house", "homestay", "lodge"}


def by_id(kind, ids):
    return osmium.FileProcessor(PBF, kind).with_filter(osmium.filter.IdFilter(list(ids)))


def district():
    # Retain only the border, avoiding a national coordinate index on the VPS.
    roles = {}
    for rel in by_id(osmium.osm.RELATION, [RELATION]):
        if (rel.tags.get("admin_level"), rel.tags.get("boundary"), rel.tags.get("name:en")) != (
            "6", "administrative", "Surkhet"
        ):
            raise ValueError("Unexpected district metadata")
        roles = {m.ref: m.role for m in rel.members if m.type == "w"}
    if not roles or set(roles.values()) - {"outer", "inner"}:
        raise ValueError("Missing or ambiguous boundary")
    ways = {w.id: [n.ref for n in w.nodes] for w in by_id(osmium.osm.WAY, roles)}
    if ways.keys() != roles.keys():
        raise ValueError("Incomplete boundary ways")
    refs = {ref for way in ways.values() for ref in way}
    points = {n.id: (n.lon, n.lat) for n in by_id(osmium.osm.NODE, refs)}

    def rings(role):
        lines = [LineString([points[n] for n in ways[k]]) for k in roles if roles[k] == role]
        polygons, *errors = polygonize_full(lines)
        if any(not error.is_empty for error in errors):
            raise ValueError("Open or invalid district rings")
        return unary_union(list(polygons.geoms))

    shape = rings("outer").difference(rings("inner"))
    if not shape.is_valid or not shape.contains(Point(81.62, 28.60)):
        raise ValueError("Surkhet boundary failed Birendranagar check")
    print("District", RELATION, "ways", len(ways), "bounds", shape.bounds, file=sys.stderr)
    return prep(shape)


def sample():
    inside = district()
    nodes = osmium.FileProcessor(PBF, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter("tourism"))
    for n in nodes:
        tags = n.tags
        if tags.get("tourism") not in CATEGORIES or not tags.get("name") or tags.get("access") == "private":
            continue
        if not inside.contains(Point(n.lon, n.lat)):
            continue
        keep = ("tourism", "name", "name:en", "addr:city", "addr:municipality", "addr:street", "addr:place", "addr:full", "addr:housenumber")
        yield {"type": "node", "id": n.id, "lat": n.lat, "lon": n.lon,
               "tags": {k: tags[k] for k in keep if k in tags}}


if __name__ == "__main__":
    from itertools import islice
    print(json.dumps({"elements": list(islice(sample(), 10))}))
