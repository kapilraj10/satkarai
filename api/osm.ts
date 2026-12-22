import { z } from "zod";
import type { Filters, DiscoveryProvider } from "./providers";
import { digest } from "./security";
import { listing } from "./sources";
import { boundedJson } from "./response";

export const terms = "https://www.openstreetmap.org/copyright";
export const publicServer = "https://overpass-api.de/api/interpreter";
// Surkhet administrative relation 4586369, converted to Overpass area ID.
const surkhetArea = 3_600_000_000 + 4_586_369;
const serverSeconds = 6;
const clientMs = (serverSeconds + 2) * 1000;
const source = "https://www.openstreetmap.org/";
const kinds = {
  hotel: "Hotel",
  resort: "Resort",
  guest_house: "Guesthouse",
  homestay: "Homestay",
  lodge: "Lodge",
} as const;
const scope = z.string().regex(/^[A-Za-z ]{1,60}$/);

// Never use a shared public Overpass service as the application's backend.
export function configuration() {
  if (
    process.env.OSM_LIVE !== "true" ||
    !process.env.OSM_OVERPASS_URL ||
    !listing.shape.source.safeParse(source).success
  )
    return;
  let endpoint: URL;
  try {
    endpoint = new URL(process.env.OSM_OVERPASS_URL);
  } catch {
    return;
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    /(^|\.)overpass-api\.de\.?$/.test(endpoint.hostname)
  )
    return;
  return {
    endpoint,
    approval: digest(JSON.stringify(["osm-nepal", terms, endpoint.href])),
  };
}
export function query(f: Filters) {
  const district = scope.parse(f.district);
  const selected = Object.entries(kinds)
    .filter(([, v]) => f.categories.includes(v))
    .map(([k]) => k);
  if (!selected.length) throw Error("categories");
  const boundary =
    district === "Surkhet"
      ? `area(${surkhetArea})->.district;`
      : `area["ISO3166-1"="NP"]["admin_level"="2"]->.np;
rel(area.np)["boundary"="administrative"]["admin_level"="6"]["name:en"~"^${district}( District)?$",i];
map_to_area->.district;`;
  return `[out:json][timeout:${serverSeconds}][maxsize:33554432];
${boundary}
nwr(area.district)["tourism"~"^(${selected.join("|")})$"]["name"]["access"!="private"];
out center 10;`;
}
const element = z.object({
  type: z.enum(["node", "way", "relation"]),
  id: z.number().int().positive().safe(),
  tags: z.record(z.string(), z.string()),
  lat: z.number().optional(),
  lon: z.number().optional(),
  center: z.object({ lat: z.number(), lon: z.number() }).optional(),
});
const payload = z.object({
  elements: z.array(element).max(10),
  remark: z.never().optional(),
});
export async function requestOsm(
  endpoint: URL,
  f: Filters,
  report?: (info: object) => void,
) {
  const url = new URL(endpoint);
  const params = new URLSearchParams({ data: query(f) });
  // Use a short, read-only GET for the single manual check. Retain POST for private instances.
  const manual = url.href === publicServer;
  if (manual) url.search = params.toString();
  const started = performance.now();
  const response = await fetch(url, {
    method: manual ? "GET" : "POST",
    redirect: "error",
    signal: AbortSignal.timeout(clientMs),
    headers: {
      "User-Agent": "SatkarHMS-Discovery/2.1 (Nepal hospitality review)",
    },
    body: manual ? undefined : params,
  });
  report?.({
    status: response.status,
    headersMs: Math.round(performance.now() - started),
    retryAfter: response.headers.get("retry-after"),
    contentType: response.headers.get("content-type"),
  });
  const data = await boundedJson(response);
  if (data && typeof data === "object" && "remark" in data) {
    const message = String(data.remark);
    throw Error(
      /timed out/i.test(message)
        ? "Overpass query timeout"
        : /out of memory/i.test(message)
          ? "Overpass memory limit"
          : "Overpass returned a remark; refusing partial results",
    );
  }
  return normalize(data, f);
}

export function normalize(data: unknown, f: Filters) {
  if (!f.district || !f.province) throw Error("Choose a district");
  const { province, district } = f;
  return payload.parse(data).elements.flatMap((e) => {
    const t = e.tags;
    const category = kinds[t.tourism as keyof typeof kinds];
    const { lat, lon } = e.center ?? e;
    if (
      !category ||
      !f.categories.includes(category) ||
      t.access === "private" ||
      !lat ||
      !lon ||
      lat < 26 ||
      lat > 31 ||
      lon < 80 ||
      lon > 89
    )
      return [];
    const city = t["addr:city"] || t["addr:municipality"];
    if (f.municipality && city?.toLowerCase() !== f.municipality.toLowerCase())
      return [];
    const address =
      t["addr:full"] ||
      [t["addr:housenumber"], t["addr:street"], t["addr:place"]]
        .filter(Boolean)
        .join(" ");
    const result = listing.safeParse({
      name: t["name:en"] || t.name,
      city: city || district + " (district)",
      address: address || `Map pin ${lat.toFixed(6)}, ${lon.toFixed(6)}`,
      source: source + e.type + "/" + e.id,
    });
    if (!result.success) return [];
    // Contacts may be personal. Project only the reviewed property fields.
    return [
      {
        ...result.data,
        province,
        district,
        category,
        verification: "unverified" as const,
        publicBusinessOnly: true as const,
      },
    ];
  });
}

export const osm: DiscoveryProvider = {
  async load(f, places, p) {
    const config = configuration();
    if (
      !config ||
      p.id !== "osm-nepal" ||
      p.terms !== terms ||
      p.approval !== config.approval ||
      !places.some(
        (v) =>
          v.province === f.province &&
          v.district === f.district &&
          (!f.municipality || v.municipality === f.municipality),
      )
    )
      throw Error("approval or location");
    return requestOsm(config.endpoint, f);
  },
};
