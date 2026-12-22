"""Bounded PBF passes. Keep border and property references, never all Nepal nodes."""
from collections import Counter
import json
from pathlib import Path
import unicodedata

import osmium as osm
import shapely as shp
from shapely.ops import polygonize_full, unary_union

KINDS = {("tourism", k): v for k, v in [
    ("hotel", "Hotel"), ("resort", "Resort"), ("guest_house", "Guesthouse"),
    ("homestay", "Homestay"), ("lodge", "Lodge")
]}
KINDS.update({("amenity", "restaurant"): "Restaurant", ("amenity", "cafe"): "Cafe"})


def label(s):
    return " ".join(unicodedata.normalize("NFKC", s or "").split())


def fields(tags):
    name = label(tags.get("name:en") or tags.get("name"))
    if not name or tags.get("access") in {"no", "private"} or tags.get("disused") == "yes":
        return
    kind = KINDS.get(("tourism", tags.get("tourism"))) or KINDS.get(("amenity", tags.get("amenity")))
    if not kind:
        return
    address = label(tags.get("addr:full") or " ".join(
        tags.get(key, "") for key in ("addr:housenumber", "addr:street", "addr:place")
    ))
    return name, address or None, kind


def read(path, entities, filter_):
    return osm.FileProcessor(str(path), entities).with_filter(filter_)


def geometry(parts, ways, nodes):
    def rings(role):
        lines = [shp.LineString([nodes[n] for n in ways[w]]) for w, r in parts if r == role]
        polys, *errors = polygonize_full(lines)
        if any(not e.is_empty for e in errors):
            raise ValueError("Unclosed rings")
        return unary_union(list(polys.geoms))

    result = rings("outer").difference(rings("inner"))
    if result.is_empty or not result.is_valid:
        raise ValueError("Invalid polygon")
    return result



def read_boundaries(path, district_ids):
    relations={}
    for r in read(path,osm.osm.RELATION,osm.filter.IdFilter(list(district_ids.values()))):
        if r.tags.get("boundary")!="administrative" or r.tags.get("admin_level")!="6":
            raise ValueError("Unexpected district relation "+str(r.id))
        relations[r.id]=[(m.ref,m.role or "outer") for m in r.members if m.type=="w" and m.role in {"","outer","inner"}]
    missing=set(district_ids.values())-relations.keys()
    if missing:raise ValueError("Missing district relations "+str(sorted(missing)))
    needed={way for parts in relations.values() for way,_ in parts}
    ways={w.id:[n.ref for n in w.nodes] for w in read(path,osm.osm.WAY,osm.filter.IdFilter(list(needed)))}
    missing=needed-ways.keys()
    if missing:raise ValueError("Missing boundary ways "+str(sorted(missing)[:20]))
    refs={node for values in ways.values() for node in values}
    nodes={n.id:(n.lon,n.lat) for n in read(path,osm.osm.NODE,osm.filter.IdFilter(list(refs)))}
    shapes={}
    for rid,parts in relations.items():
        shape=geometry(parts,ways,nodes)
        if shape.area==0:raise ValueError("Empty district "+str(rid))
        shapes[rid]=shape
    return relations,ways,nodes,shapes


def extract(path,district_ids):
    stats=Counter()
    relations,ways,bnodes,shapes=read_boundaries(path,district_ids)
    ids=list(district_ids.values())
    tree=shp.STRtree([shapes[i] for i in ids])
    for name,rid in district_ids.items():
        if not shapes[rid].is_valid:raise ValueError("Invalid district "+name)
    stats["district_boundaries"]=len(shapes)

    def rows():
        for n in read(path,osm.osm.NODE,osm.filter.TagFilter(*KINDS)):
            data=fields(n.tags)
            if data:
                hits=tree.query(shp.Point(n.lon,n.lat),predicate="within")
                if len(hits)==1:
                    rid=ids[int(hits[0])];stats["node"]+=1
                    yield name_for[rid],"node",n.id,*data,n.lon,n.lat
                elif len(hits)>1:stats["ambiguous"]+=1
        boundary_ways=set(ways)
        candidates={}
        for w in read(path,osm.osm.WAY,osm.filter.TagFilter(*KINDS)):
            data=fields(w.tags)
            if data and w.id not in boundary_ways and w.is_closed() and len(w.nodes)>=4:
                candidates[w.id]=(data,[n.ref for n in w.nodes])
        refs={n for _,ns in candidates.values() for n in ns}
        coords={n.id:(n.lon,n.lat) for n in read(path,osm.osm.NODE,osm.filter.IdFilter(list(refs)))}
        for wid,(data,ns) in candidates.items():
            try:shape=shp.Polygon([coords[n] for n in ns])
            except KeyError:stats["invalid_properties"]+=1;continue
            if not shape.is_valid or shape.is_empty:stats["invalid_properties"]+=1;continue
            point=shape.representative_point();hits=tree.query(point,predicate="within")
            if len(hits)==1:
                rid=ids[int(hits[0])];stats["way"]+=1
                yield name_for[rid],"way",wid,*data,point.x,point.y
            elif len(hits)>1:stats["ambiguous"]+=1
        stats["unsupported_ways"]+=1
    name_for={rid:name for name,rid in district_ids.items()}
    return rows(),stats
