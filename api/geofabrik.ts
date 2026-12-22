import {Pool} from "pg"
import type { Filters } from "./providers"

// Provider-facing input stays independent of scheduling, transport and reporting.
export interface RegionalIndex {
 search(filters: Filters, version: string):Promise<{total:number,rows:Property[]}>
}
interface Property {
 name:string;address:string;city:string;district:string;province:string;
 category:string;longitude:number;latitude:number;sources:string[];verification:"unverified"
}
export type DiscoverySummary = {jobId:string;version:string;region:Filters;matched:number;staged:number}
export interface InternalReport { summarize(day:string, completed:ReadonlyArray<DiscoverySummary>):Promise<string> }

export class Geofabrik implements RegionalIndex {
 constructor(private db:Pool){}
 async search(f:Filters,version:string) {
 const {rows}=await this.db.query<Property & {total:number}>(`
 WITH candidates AS (
 SELECT p.name,l.municipality city,l.district,l.province,p.category,p.longitude,p.latitude,p.verification,
 coalesce(p.address,'Map pin '||round(p.latitude::numeric,6)||', '||round(p.longitude::numeric,6)) address,
 'https://www.openstreetmap.org/'||osm_type||'/'||osm_id AS url
 FROM geo_properties p JOIN locations l ON l.id=p.location_id
 WHERE p.version=$1 AND l.province=$2 AND ($3::text IS NULL OR l.district=$3)
 AND ($4::text IS NULL OR l.municipality=$4) AND p.category=ANY($5::text[])
 ), combined AS (
 SELECT *,array_agg(url) OVER (PARTITION BY lower(name),lower(city),lower(address),district
 ORDER BY url ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) sources
 FROM candidates)
 SELECT *,count(*) OVER()::int AS total FROM combined WHERE url=sources[1]
 ORDER BY name,city,address,url LIMIT 500`,[version,f.province,f.district,f.municipality,f.categories])
 return {total:rows[0]?.total??0,rows}
 }
}
