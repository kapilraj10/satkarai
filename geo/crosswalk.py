"""Build geo/nepal-crosswalk.tsv: verify candidate municipality relations against PBF tags.

Usage: python geo/crosswalk.py NEPAL.osm.pbf CANDIDATES.json db/002_discovery.sql geo/nepal-crosswalk.tsv
CANDIDATES.json is a list of [district, municipality, relation, district_relation].
Only relation tags are read (one ID-filtered relation pass); no geometry is built.
"""
import difflib, json, re, sys
import osmium as o
STOP = re.compile(r"\b(rural|municipality|sub-metropolitan|metropolitan|city|district|gaunpalika|nagarpalika)\b|जिल्ला")
def norm(v):
    return re.sub(r"[^a-z0-9]", "", STOP.sub("", re.sub(r"\(.*?\)", "", (v or "").lower())))
def similar(a, b, cut):
    a, b = norm(a), norm(b)
    return bool(a) and (a == b or difflib.SequenceMatcher(None, a, b).ratio() >= cut)

def main():
    pbf, rows_path, seed, out = sys.argv[1:5]
    rows = json.load(open(rows_path))
    locs = re.findall(r"\('([^']+)','([^']+)','([^']+)'\)", open(seed).read())
    province = {d: p for p, d, m in locs}
    locset = {(d, m) for p, d, m in locs}
    ids = {r[2] for r in rows} | {r[3] for r in rows}
    tags = {}
    for r in o.FileProcessor(pbf, o.osm.RELATION).with_filter(o.filter.IdFilter(list(ids))):
        tags[r.id] = dict(r.tags)
    lines, stats = [], {"exact": 0, "similar": 0, "review": 0, "rejected": 0}
    mapped = set()
    for dist, muni, rel, parent in sorted(rows):
        t, pt = tags.get(rel, {}), tags.get(parent, {})
        dname = {pt.get("name:en"), pt.get("name")}
        ok = (t.get("boundary"), t.get("admin_level")) == ("administrative", "7") and \
             (pt.get("boundary"), pt.get("admin_level")) == ("administrative", "6") and \
             (dist, muni) in locset and any(similar(dist, n, 0.8) for n in dname if n)
        osm_name = t.get("name:en") or t.get("name") or ""
        if not ok:
            stats["rejected"] += 1; print("REJECT", dist, muni, rel, t.get("admin_level"), osm_name, pt.get("name:en"), pt.get("name"), file=sys.stderr); continue
        alias = "" if osm_name == muni else osm_name
        status = "exact" if not alias else ("similar" if similar(muni, osm_name, 0.8) else "review")
        stats[status] += 1
        mapped.add((dist, muni))
        lines.append("\t".join([province[dist], dist, str(parent), muni, str(rel), alias, status]))
    missing = sorted(locset - mapped)
    with open(out, "w") as f:
        f.write("# province\tdistrict\tdistrict_relation\tmunicipality\tmunicipality_relation\tosm_name_if_different\tname_check\n")
        f.write("# Candidate crosswalk. Relation tags (admin level, district name) were checked against the\n")
        f.write("# Geofabrik Nepal snapshot 2026-12-20 (sha256 d06e9173…). Geometry (containment, full district\n")
        f.write("# coverage) is only verified when a district is processed; failures leave the district unprocessed.\n")
        f.write("# name_check: exact | similar (normalized spelling variant) | review (different name: an admin must\n")
        f.write("# approve it in Geographic Coverage before the district can be processed).\n")
        f.write("\n".join(lines) + "\n")
    print(json.dumps({**stats, "missing": missing}))


if __name__ == "__main__":
    main()
