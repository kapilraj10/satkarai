import { boundedJson } from "./response";
import { osm } from "./osm";
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { listing } from "./sources";
import { digest } from "./security";

export const categories = [
  "Hotel",
  "Resort",
  "Guesthouse",
  "Homestay",
  "Lodge",
  "Restaurant",
  "Cafe",
] as const;
const label = listing.shape.name;
export const search = z
  .object({
    provider: z.string().regex(/^[a-z0-9-]{1,64}$/),
    province: label.optional(),
    district: label.optional(),
    municipality: label.optional(),
    custom: label.optional(),
    categories: z.array(z.enum(categories)).min(1).max(categories.length),
  })
  .strict()
  .refine((v) =>
    v.custom
      ? !v.province && !v.district && !v.municipality
      : v.province && (!v.municipality || v.district),
  );
export type Filters = z.infer<typeof search>;
export type Place = {
  province: string;
  district: string;
  municipality: string;
};
const record = listing
  .extend({
    province: label,
    district: label,
    category: z.enum(categories),
    verification: z.enum(["unverified", "source-confirmed"]),
    email: z.string().email().max(254).toLowerCase().optional(),
    phone: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/)
      .optional(),
    website: z
      .string()
      .url()
      .max(1000)
      .refine((s) => {
        const u = new URL(s);
        return u.protocol === "https:" && !u.username && !u.password;
      })
      .optional(),
    publicBusinessOnly: z.literal(true),
  })
  .strict();
type Row = z.infer<typeof record>;
export type Provider = {
  id: string;
  kind: string;
  approval: string;
  terms: string;
};
export interface DiscoveryProvider {
  load(filters: Filters, places: Place[], provider: Provider): Promise<Row[]>;
}
const sandbox: DiscoveryProvider = {
  async load(f, places) {
    const p = places[0];
    const city = f.custom ?? p.municipality;
    const key = digest(city + (f.custom ? "" : p.district)).slice(0, 16);
    const rows = Array.from({ length: 26 }, (_, i): Row => ({
      name: "Demo " + categories[i % 5] + " " + ((i % 25) + 1),
      address: "Sample Lane " + (i + 1),
      city,
      district: f.custom ? "" : p.district,
      province: f.custom ? "" : p.province,
      category: categories[i % 5],
      source: "https://sandbox.example/" + key + "/" + i,
      verification: "unverified",
      publicBusinessOnly: true,
      email: i % 2 ? undefined : "office" + i + "@sandbox.example",
    }));
    return [...rows, { ...rows[0], source: rows[0].source + "/reference" }];
  },
};
// Only pre-reviewed local exports. No URL fetching or browser-supplied file paths.
const snapshot: DiscoveryProvider = {
  async load(f, places, p) {
    const path = (process.env.DISCOVERY_DIR || "/data") + "/" + p.id + ".json";
    if ((await stat(path)).size > 2_000_000) throw Error("size");
    const raw = await readFile(path, "utf8");
    if (digest(raw) !== p.approval) throw Error("approval");
    return match(JSON.parse(raw), f, places);
  },
};
function match(data: unknown, f: Filters, places: Place[]) {
  const rows = z.array(record).max(2000).parse(data);
  const valid = new Set(
    places.map((v) => [v.province, v.district, v.municipality].join("\t")),
  );
  return rows.filter((r) =>
    f.custom
      ? [r.address, r.city, r.district].some((v) =>
          v.toLowerCase().includes(f.custom!.toLowerCase()),
        )
      : valid.has([r.province, r.district, r.city].join("\t")),
  );
}
const licensed: DiscoveryProvider = {
  async load(f, places, p) {
    const endpoint = new URL(process.env.DISCOVERY_SEARCH_URL || "");
    const token = process.env.DISCOVERY_SEARCH_TOKEN;
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      !token ||
      digest(JSON.stringify([p.id, p.terms, endpoint.href])) !== p.approval
    )
      throw Error("approval");
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(f),
    });
    return match(await boundedJson(response), f, places);
  },
};
export const adapters: Record<string, DiscoveryProvider> = {
  synthetic: sandbox,
  osm,
  dataset: snapshot,
  directory: snapshot,
  "licensed-search": licensed,
  website: snapshot,
};
export async function lookup(f: Filters, places: Place[], provider: Provider) {
  const rows = await adapters[provider.kind].load(f, places, provider);
  const branches = new Map<string, Row & { sources: string[] }>();
  const urls = new Map<string, string>();
  for (const r of rows) {
    if (!f.categories.includes(r.category)) continue;
    const key = JSON.stringify(
      [r.name, r.city, r.address].map((v) => v.toLowerCase()),
    );
    if (urls.has(r.source) && urls.get(r.source) !== key)
      throw Error("ambiguous source");
    urls.set(r.source, key);
    const prior = branches.get(key);
    if (prior) {
      if (prior.district !== r.district || prior.province !== r.province)
        throw Error("ambiguous district");
      if (!prior.sources.includes(r.source)) prior.sources.push(r.source);
    } else branches.set(key, { ...r, sources: [r.source] });
  }
  return Array.from(branches.values()).slice(0, 500);
}
