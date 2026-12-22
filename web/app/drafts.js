"use client";
// Campaign drafts, approved-directory import and consent recording (Phase 1 workflow, unchanged).
// Selecting a lead for a draft never grants permission or sends a message.
import { useEffect, useState } from "react";
export default function Drafts({ api, run, edit }) {
  const [rows, setRows] = useState([]),
    [drafts, setDrafts] = useState([]),
    [chosen, choose] = useState(""),
    [city, setCity] = useState(""),
    [note, show] = useState("");
  const draft = drafts.find((d) => d.id === chosen);
  function form(fn) {
    return (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      const data = Object.fromEntries(new FormData(f));
      run(() => fn(data, f));
    };
  }
  async function refresh(filter = city) {
    const [leads, campaigns] = await Promise.all([
      api("leads" + (filter ? "?city=" + encodeURIComponent(filter) : "")),
      api("campaigns"),
    ]);
    setRows(leads);
    setDrafts(campaigns.filter((c) => c.status === "draft"));
    setCity(filter);
  }
  useEffect(() => {
    run(() => refresh(""));
  }, []);
  async function ingest({ location, list }, f) {
    const lines = list.trim().split(/\r?\n/);
    if (lines.length > 50) throw Error("Import up to 50 rows at a time.");
    const failed = [];
    for (const line of lines) {
      const parts = line.split("\t");
      const [name, address, source] = parts;
      try {
        if (parts.length !== 3) throw Error();
        await api("leads", { name, address, city: location, source });
      } catch (e) {
        if (e.message && !e.message.includes("(400)")) throw e;
        failed.push(line);
      }
    }
    f.elements.list.value = failed.join("\n");
    await refresh(location.trim());
    show(
      lines.length -
        failed.length +
        " added. " +
        failed.length +
        " duplicate, invalid or unapproved rows left in the form.",
    );
  }
  return (
    <div className="drafts">
      <h2>Campaign drafts and consent</h2>
      <p>
        Review public listings and build a shortlist. Selection never
        grants permission or sends a message.
      </p>
      {edit && (
        <div className="tools">
          <details>
            <summary>Import listings</summary>
            <form onSubmit={form(ingest)}>
              <input name="location" required placeholder="City" />
              <p>
                Paste up to 50 spreadsheet rows from an approved hotel
                directory. Use three tab-separated columns in this
                order.
              </p>
              <textarea
                name="list"
                required
                placeholder="Hotel name    Street address    HTTPS listing link"
              />
              <button>Import hotels</button>
            </form>
          </details>
          <details>
            <summary>New draft</summary>
            <form
              onSubmit={form(async (data, f) => {
                const d = await api("campaigns", data);
                await refresh();
                choose(d.id);
                f.reset();
              })}
            >
              <input
                name="name"
                required
                placeholder="Campaign name"
              />
              <select name="channel">
                <option value="email">Email</option>
                <option value="sms">SMS</option>
              </select>
              <button>Create draft</button>
            </form>
          </details>
        </div>
      )}
      <section>
        <div className="bar">
          <form
            key={city}
            onSubmit={form(({ filter }) => refresh(filter.trim()))}
          >
            <input
              name="filter"
              defaultValue={city}
              placeholder="All cities"
            />
            <button>Filter</button>
          </form>
          <select
            aria-label="Draft"
            value={draft?.id || ""}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">Choose draft to shortlist</option>
            {drafts.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} · {d.channel.toUpperCase()} (
                {d.members.length})
              </option>
            ))}
          </select>
        </div>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "Pick",
                  "Hotel / Source",
                  "City",
                  "Email",
                  "SMS",
                  "Permission",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => {
                const picked = draft?.members.includes(l.id) ?? false;
                return (
                  <tr key={l.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={"Select " + l.name}
                        checked={picked}
                        disabled={!edit || !draft}
                        onChange={() =>
                          run(async () => {
                            await api(
                              "campaigns/" +
                                draft.id +
                                (picked ? "/remove" : "/leads"),
                              { leadId: l.id },
                            );
                            await refresh();
                          })
                        }
                      />
                    </td>
                    <td>
                      <a
                        href={l.source}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {l.name} ↗
                      </a>
                      <div>{l.address}</div>
                    </td>
                    <td>{l.city}</td>
                    {[l.email, l.sms].map((v, i) => (
                      <td key={i}>
                        <span className={v}>{v}</span>
                      </td>
                    ))}
                    <td>
                      {edit && (
                        <details>
                          <summary>Record</summary>
                          <form
                            onSubmit={form(async (data, f) => {
                              await api(
                                "leads/" + l.id + "/consent",
                                data,
                              );
                              f.reset();
                              f.closest("details").open = false;
                              await refresh();
                            })}
                          >
                            <select name="channel">
                              <option value="email">Email</option>
                              <option value="sms">SMS</option>
                            </select>
                            <select name="decision">
                              <option value="revoked">Revoke</option>
                              <option value="granted">
                                Record grant
                              </option>
                            </select>
                            <input
                              name="evidence"
                              required
                              placeholder="Sales evidence reference"
                            />
                            <button>Save</button>
                          </form>
                        </details>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p>
          {rows.length
            ? rows.length + " hotels shown · latest 100 per search"
            : "No hotels found. Try another city or import approved listings."}
        </p>
      </section>
      {note && <p role="note">{note}</p>}
    </div>
  );
}
