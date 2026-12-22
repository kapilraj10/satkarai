"use client";
import { useEffect, useState } from "react";
const types = ["Hotel", "Resort", "Guesthouse", "Homestay", "Lodge"];
const dining = ["Restaurant", "Cafe"];
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "unknown");
// Every stored search names where its rows came from, so an earlier live sample
// or an older map snapshot is never presented as the current offline result.
function source(j) {
  if (j.provider === "osm-nepal") return "Overpass live sample · max 10 features";
  if (j.provider === "sandbox") return "Sandbox · synthetic";
  if (j.dataset_version)
    return (
      "Geofabrik snapshot " +
      day(j.snapshot) +
      " · " +
      j.dataset_version.slice(0, 12) +
      (j.current_dataset ? " · current" : " · older dataset")
    );
  return j.provider;
}
const fresh = (j) => j && j.provider !== "osm-nepal" && (!j.dataset_version || j.current_dataset);
function Select({ label, list, value, change, disabled }) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => change(e.target.value)}
    >
      <option value="">{label}</option>
      {[...new Set(list)].map((v) => (
        <option key={v}>{v}</option>
      ))}
    </select>
  );
}
const describe = (f) => f.custom || f.municipality || f.district || f.province;
export default function Discovery({ api, edit, run }) {
  const [options, setOptions] = useState({ providers: [], locations: [] }),
    [provider, setProvider] = useState(""),
    [area, setArea] = useState({}),
    [categories, check] = useState(types);
  const [jobs, setJobs] = useState([]),
    [job, setJob] = useState(),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [page, setPage] = useState(1),
    [filters, filter] = useState({}),
    [results, setResults] = useState(),
    [picked, pick] = useState([]),
    [version, refresh] = useState(0);
  const active = job && ["queued", "running", "retrying"].includes(job.state);
  const { province, district, municipality, custom } = area;
  const locations = options.locations;
  const osm = provider === "osm-nepal";
  const chosen = options.providers.find((p) => p.id === provider);
  const geo = chosen?.kind === "geofabrik";
  // Offline datasets are per district; show the one for the chosen district (or the only one).
  const datasets = chosen?.datasets || [];
  const dataset = datasets.find((d) => d.district === district) || (datasets.length === 1 && !district ? datasets[0] : null);
  const kinds = geo
    ? [...types, ...dining].filter((k) => !dataset?.categories || dataset.categories.includes(k))
    : types;
  function open(j) {
    setJob(j);
    pick([]);
    setNotice("");
    filter({});
    setPage(1);
    setResults(null);
    setError("");
  }
  useEffect(() => {
    let alive = true;
    Promise.all([api("discovery/options"), api("discovery")])
      .then(([o, list]) => {
        if (!alive) return;
        setOptions(o);
        setProvider(
          o.providers.find((p) => p.kind === "synthetic")?.id ||
            o.providers.find((p) => p.kind !== "osm")?.id ||
            "",
        );
        setJobs(list);
        open(list.find(fresh));
      })
      .catch((e) => setError(e.message));
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    let alive = true,
      timer;
    async function poll() {
      try {
        const current = await api("discovery/" + job.id);
        if (alive) {
          setJob(current);
          setError("");
          setJobs((list) =>
            list.map((j) => (j.id === current.id ? current : j)),
          );
        }
      } catch (e) {
        if (alive) setError(e.message);
      }
      if (alive) timer = setTimeout(poll, 650);
    }
    timer = setTimeout(poll, 450);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [job?.id, active]);
  useEffect(() => {
    if (job?.state !== "completed") return;
    let alive = true;
    setResults(null);
    const timer = setTimeout(
      () =>
        api(
          "discovery/" +
            job.id +
            "/results?" +
            new URLSearchParams({ ...filters, page }),
        )
          .then((v) => {
            if (alive) {
              setResults(v);
              setError("");
            }
          })
          .catch((e) => {
            if (alive) setError(e.message);
          }),
      180,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [job?.id, job?.state, filters, page, version]);
  function change(key, value) {
    const f = { ...filters };
    if (value) f[key] = value;
    else delete f[key];
    filter(f);
    setPage(1);
  }
  const total = results?.total ?? 0;
  return (
    <div className="discover">
      <small>NEPAL / BUSINESS DIRECTORY</small>
      <h1>Find hospitality leads</h1>
      <p>
        Search by location, check sources and import only the properties you
        review.
      </p>
      {edit && (
        <section className="searchbox">
          <div className="bar">
            <b>Search area</b>
            <select
              aria-label="Provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
            >
              {!provider && <option value="">Choose provider</option>}
              {options.providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.kind === "synthetic"
                    ? "Sandbox · synthetic listings"
                    : p.kind === "osm"
                      ? "OpenStreetMap · live"
                      : p.kind === "geofabrik"
                        ? "OpenStreetMap offline · " +
                          (p.datasets?.length === 1
                            ? p.datasets[0].district + " · snapshot " + day(p.datasets[0].snapshot)
                            : (p.datasets?.length || 0) + " processed districts")
                        : p.id + " · " + p.kind}
                </option>
              ))}
            </select>
          </div>
          {osm && (
            <p>
              Choose a province and district. Up to 10 map features per search.
              Municipal filtering requires a matching address tag. Contact
              details are excluded.
            </p>
          )}
          {geo && (
            <p>
              {dataset
                ? "Offline Geofabrik extract, snapshot " + day(dataset.snapshot) + ", version " + dataset.version.slice(0, 12) + "."
                : district
                  ? district + " has not been processed yet (see Geographic Coverage)."
                  : "Choose a processed district."}
              {" Covers " + datasets.map((d) => d.district).join(", ") + (datasets.length === 1 ? " district only." : " districts only.")}{" "}
              Unverified map data. Contact details are excluded. No network
              request is made.
            </p>
          )}
          <div className="areas">
            <Select
              label="Province"
              list={locations.map((l) => l.province)}
              value={province || ""}
              change={(v) => setArea(v ? { province: v } : {})}
            />
            <Select
              label="All districts"
              list={locations
                .filter((l) => l.province === province)
                .map((l) => l.district)}
              value={district || ""}
              disabled={!province}
              change={(v) =>
                setArea(v ? { province, district: v } : { province })
              }
            />
            <Select
              label="All municipalities"
              list={locations
                .filter(
                  (l) => l.district === district && l.province === province,
                )
                .map((l) => l.municipality)}
              disabled={!district}
              value={municipality || ""}
              change={(v) =>
                setArea(
                  v
                    ? { province, district, municipality: v }
                    : { province, district },
                )
              }
            />
            <input
              disabled={osm}
              placeholder={osm ? "District required" : "Or custom location"}
              maxLength={180}
              value={custom || ""}
              onChange={(e) => setArea({ custom: e.target.value })}
            />
          </div>
          <div className="bar">
            <div className="chips">
              {kinds.map((t) => (
                <label key={t}>
                  <input
                    type="checkbox"
                    checked={categories.includes(t)}
                    onChange={(e) =>
                      check(
                        e.target.checked
                          ? [...categories, t]
                          : categories.filter((c) => c !== t),
                      )
                    }
                  />
                  {t}
                </label>
              ))}
            </div>
            <button
              disabled={
                !provider ||
                (osm && !district) ||
                active ||
                (!province && !custom?.trim()) ||
                !categories.some((c) => kinds.includes(c))
              }
              onClick={() =>
                run(async () => {
                  const j = await api("discovery", {
                    ...area,
                    provider,
                    categories: categories.filter((c) => kinds.includes(c)),
                  });
                  setJobs([j, ...jobs].slice(0, 25));
                  open(j);
                })
              }
            >
              Search Hotels
            </button>
          </div>
          {!provider && <p>No enabled providers.</p>}
        </section>
      )}
      {!job && jobs.length > 0 && (
        <section>
          <div className="bar">
            <p>
              Earlier searches keep their stored results and original source.
              Choose one to review it.
            </p>
            <select
              aria-label="Recent searches"
              value=""
              onChange={(e) => open(jobs.find((j) => j.id === e.target.value))}
            >
              <option value="">Recent searches</option>
              {jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {describe(j.filters)} · {source(j)} ·{" "}
                  {new Date(j.created_at).toLocaleString()}
                </option>
              ))}
            </select>
          </div>
        </section>
      )}
      {job && (
        <section>
          <div className="bar">
            <div>
              <small>
                {job.provider.toUpperCase()} / {job.state.toUpperCase()}
              </small>
              <h2>{describe(job.filters)}</h2>
              <p className="source">
                {source(job)} · searched{" "}
                {new Date(job.created_at).toLocaleString()}
              </p>
            </div>
            <select
              aria-label="Recent searches"
              value={job.id}
              onChange={(e) => open(jobs.find((j) => j.id === e.target.value))}
            >
              {jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {describe(j.filters)} · {source(j)} ·{" "}
                  {new Date(j.created_at).toLocaleString()}
                </option>
              ))}
            </select>
          </div>
          <div className="meter">
            <progress max="100" value={job.progress} />
            {job.progress}%{" "}
            {active && edit && (
              <button
                onClick={() =>
                  run(async () =>
                    setJob(await api("discovery/" + job.id + "/cancel", {})),
                  )
                }
              >
                Cancel
              </button>
            )}
          </div>
          {!fresh(job) && (
            <p role="note" className="stale">
              {job.provider === "osm-nepal"
                ? "Earlier live Overpass sample, capped at 10 features. These are not results from the current offline dataset."
                : "Stored results from an older map snapshot. Run a new search for the current dataset."}
            </p>
          )}
          {job.error && (
            <p role="alert">
              {job.error} · attempt {job.attempts} of 3
            </p>
          )}
          {job.state === "completed" && (
            <>
              <div className="bar">
                <input
                  placeholder="Search results"
                  maxLength={100}
                  value={filters.q || ""}
                  onChange={(e) => change("q", e.target.value)}
                />
                <Select
                  label="All categories"
                  list={[...types, ...dining]}
                  value={filters.category || ""}
                  change={(v) => change("category", v)}
                />
                <Select
                  label="All verification states"
                  list={["source-confirmed", "unverified"]}
                  value={filters.verification || ""}
                  change={(v) => change("verification", v)}
                />
                {edit && (
                  <button
                    disabled={!picked.length}
                    onClick={() =>
                      run(async () => {
                        await api("discovery/" + job.id + "/import", {
                          ids: picked,
                        });
                        setNotice(
                          picked.length +
                            " reviewed listings imported. Campaigns unchanged.",
                        );
                        pick([]);
                        refresh((v) => v + 1);
                      })
                    }
                  >
                    Import reviewed ({picked.length})
                  </button>
                )}
              </div>
              <p role="status">{notice}</p>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      {[
                        "Pick",
                        "Property",
                        "Location",
                        "Business contacts",
                        "Evidence",
                        "Eligibility",
                      ].map((k) => (
                        <th key={k}>{k}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {results?.rows.map((r) => (
                      <tr key={r.id}>
                        <td>
                          {r.lead_id ? (
                            "Imported"
                          ) : (
                            <input
                              type="checkbox"
                              aria-label={"Review " + r.name + " " + r.address}
                              checked={picked.includes(r.id)}
                              disabled={
                                !edit ||
                                (picked.length >= 50 && !picked.includes(r.id))
                              }
                              onChange={(e) =>
                                pick(
                                  e.target.checked
                                    ? [...picked, r.id]
                                    : picked.filter((v) => v !== r.id),
                                )
                              }
                            />
                          )}
                        </td>
                        <td>
                          <b>{r.name}</b>
                          <div>{r.category}</div>
                        </td>
                        <td>
                          {r.address}
                          <div>
                            {[r.city, r.district, r.province]
                              .filter(Boolean)
                              .join(", ")}
                          </div>
                        </td>
                        <td>
                          {r.email || "—"}
                          <div>{r.phone || "—"}</div>
                          {r.website && (
                            <a
                              href={r.website}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Website ↗
                            </a>
                          )}
                        </td>
                        <td>
                          {r.verification}
                          <div>
                            {new Date(r.discovered_at).toLocaleDateString()}
                          </div>
                          {r.sources.map((url, i) => (
                            <a
                              key={url}
                              href={url}
                              title={url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Source {i + 1} ↗{" "}
                            </a>
                          ))}
                        </td>
                        <td>
                          Email · {r.email ? "Blocked" : "Missing"}
                          <div>SMS · {r.phone ? "Blocked" : "Missing"}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {results && !total && (
                <p>No matches. Try a wider area or clear the filters.</p>
              )}
              <div className="bar">
                <p>
                  {results
                    ? (job.match_count != null && job.match_count !== total
                        ? job.match_count + " matched in dataset · "
                        : "") +
                      total +
                      " properties · page " +
                      page +
                      " of " +
                      Math.max(1, Math.ceil(total / 10))
                    : "Loading…"}
                </p>
                <div>
                  <button
                    disabled={page === 1}
                    onClick={() => setPage(page - 1)}
                  >
                    Previous
                  </button>{" "}
                  <button
                    disabled={page * 10 >= total}
                    onClick={() => setPage(page + 1)}
                  >
                    Next
                  </button>
                </div>
              </div>
              <p>
                Selections persist across pages and filters, up to 50. Public
                contact details do not authorize outreach. Email and SMS are
                disabled.
              </p>
            </>
          )}
        </section>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
