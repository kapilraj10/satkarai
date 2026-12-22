"use client";
import { useMemo, useState } from "react";
import { Badge, CATEGORIES, Card, Head, Pager, State, qs, useLoad } from "../ui";

export default function Directory({ ctx }) {
  const locations = useLoad(() => ctx.api("locations"));
  const [f, setF] = useState({ province: "", district: "", municipality: "", category: "", q: "", lead: "any" });
  const [page, setPage] = useState(1), [picked, setPicked] = useState([]), [note, setNote] = useState("");
  const [search, setSearch] = useState("");
  const query = qs({ ...f, q: search, page, size: 50 });
  const data = useLoad(() => ctx.api("directory?" + query), [query]);
  const set = (k, v) => { setF((x) => ({ ...x, [k]: v, ...(k === "province" && { district: "", municipality: "" }), ...(k === "district" && { municipality: "" }) })); setPage(1); };
  const provinces = useMemo(() => [...new Set((locations.data || []).map((l) => l.province))], [locations.data]);
  const districts = (locations.data || []).filter((l) => !f.province || l.province === f.province);
  const munis = districts.find((l) => l.district === f.district)?.municipalities || [];
  const key = (r) => r.osm_type + "/" + r.osm_id;
  const add = () => ctx.run(async () => {
    const items = data.data.rows.filter((r) => picked.includes(key(r))).map((r) => ({ osm_type: r.osm_type, osm_id: Number(r.osm_id) }));
    const r = await ctx.api("directory/leads", { items });
    setNote(`${r.added.length} added to Lead Management (pending review); ${r.existing.length} already there.`);
    setPicked([]);
    data.reload();
  });
  return (
    <>
      <Head eyebrow="SATKAR AI / BUSINESS DIRECTORY" title="Business Directory"
        actions={<button className="ghost" onClick={() => ctx.download("directory?" + qs({ ...f, q: search, format: "csv" }), "directory.csv")}>Export CSV</button>}>
        Every business from processed districts, with coordinates, source record, dataset version and verification status.
        Map data is unverified and contains no contact details.
      </Head>
      <Card>
        <div className="filters">
          <select aria-label="Province" value={f.province} onChange={(e) => set("province", e.target.value)}><option value="">All provinces</option>{provinces.map((p) => <option key={p}>{p}</option>)}</select>
          <select aria-label="District" value={f.district} onChange={(e) => set("district", e.target.value)}><option value="">All districts</option>{districts.map((d) => <option key={d.district}>{d.district}</option>)}</select>
          <select aria-label="Municipality" value={f.municipality} disabled={!f.district} onChange={(e) => set("municipality", e.target.value)}><option value="">All municipalities</option>{munis.map((m) => <option key={m}>{m}</option>)}</select>
          <select aria-label="Category" value={f.category} onChange={(e) => set("category", e.target.value)}><option value="">All categories</option>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select>
          <select aria-label="Lead status" value={f.lead} onChange={(e) => set("lead", e.target.value)}><option value="any">In CRM or not</option><option value="none">Not in CRM</option><option value="linked">Already in CRM</option></select>
          <form onSubmit={(e) => { e.preventDefault(); setSearch(f.q); setPage(1); }}><input type="search" placeholder="Name or address" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} /><button className="ghost">Search</button></form>
        </div>
        <State loading={data.loading} error={data.error} onRetry={data.reload} empty={data.data && !data.data.total && "No mapped businesses match. Only processed districts appear here; see Geographic Coverage."}>
          {data.data && (
            <>
              {ctx.edit && (
                <div className="bar">
                  <span>{picked.length} selected</span>
                  <button disabled={!picked.length || ctx.busy} onClick={add}>Add selected to leads</button>
                </div>
              )}
              {note && <div className="banner">{note}</div>}
              <div className="scroll">
                <table>
                  <thead><tr>{ctx.edit && <th>Pick</th>}<th>Business</th><th>Location</th><th>Coordinates</th><th>Source</th><th>Dataset</th><th>Verification</th><th>Lead</th></tr></thead>
                  <tbody>
                    {data.data.rows.map((r) => (
                      <tr key={key(r)}>
                        {ctx.edit && <td><input type="checkbox" aria-label={"Select " + r.name} disabled={!!r.lead_id} checked={picked.includes(key(r))} onChange={() => setPicked((p) => (p.includes(key(r)) ? p.filter((x) => x !== key(r)) : [...p, key(r)]))} /></td>}
                        <td data-label="Business"><b>{r.name}</b><div className="sub">{r.category} · {r.address || "No street address mapped"}</div></td>
                        <td data-label="Location">{r.municipality}<div className="sub">{r.district}, {r.province.replace(" Pradesh", "")}</div></td>
                        <td data-label="Coordinates"><a href={`https://www.openstreetmap.org/?mlat=${r.latitude}&mlon=${r.longitude}#map=17/${r.latitude}/${r.longitude}`} target="_blank" rel="noreferrer">{r.latitude.toFixed(5)}, {r.longitude.toFixed(5)}</a></td>
                        <td data-label="Source"><a href={r.source} target="_blank" rel="noreferrer">OSM {r.osm_type} {r.osm_id} ↗</a></td>
                        <td data-label="Dataset"><code title={r.dataset_version}>{r.dataset_version.slice(0, 10)}</code><div className="sub">snapshot {r.snapshot.slice(0, 10)}</div></td>
                        <td data-label="Verification"><Badge tone="warn">{r.verification}</Badge></td>
                        <td data-label="Lead">{r.lead_id ? <a href={"#/leads/" + r.lead_id}><Badge>{r.lead_review}</Badge> {r.lead_stage}</a> : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={page} total={data.data.total} size={50} onPage={setPage} />
              <p className="attribution">{data.data.attribution}</p>
            </>
          )}
        </State>
      </Card>
    </>
  );
}
