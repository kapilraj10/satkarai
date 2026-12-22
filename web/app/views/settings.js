"use client";
import { useState } from "react";
import { Card, Head, State, useLoad, when } from "../ui";

const META = {
  "research.enabled": ["Autonomous research", "Process queued and scheduled districts in the background. Off by default."],
  "research.allow_download": ["Allow extract downloads", "Let the worker download a new Nepal extract from Geofabrik when none is cached. Off by default."],
  "research.memory_limit_mb": ["Memory limit per job (MiB)", "The worker stops a preprocessing run above this. 256–1200; the maintenance container limit is 1280 MiB."],
  "research.min_free_disk_mb": ["Minimum free disk (MiB)", "Jobs wait while free disk is below this."],
  "research.min_available_memory_mb": ["Minimum available memory (MiB)", "Jobs wait while the host has less memory available."],
  "research.max_attempts": ["Attempts per job", "Failed jobs retry with exponential backoff up to this many attempts."],
  "research.retry_base_seconds": ["Retry base delay (seconds)", "First retry delay; doubles on each attempt."],
  "research.default_max_results": ["Default max results per district", "Used when a job does not set its own limit."],
  "ai.enabled": ["AI narratives", "Allow the enabled AI provider to add narratives within its budget. Deterministic output is always available."],
  "reports.email_delivery_enabled": ["Internal report email", "Records intent to email scheduled reports. The SMTP transport is not implemented, so nothing is sent."],
  "reports.email": ["Report email configuration", "Stored for the future SMTP transport. No password is stored here."],
  "monitor.interval_seconds": ["Sampling interval (seconds)", "How often the collector records host, container and application metrics. 10–300; default 30."],
  "monitor.raw_retention_hours": ["Raw sample retention (hours)", "Full-resolution samples (1 hour view) are deleted after this. 2–168."],
  "monitor.rollup_retention_days": ["History retention (days)", "Five-minute averages and peaks for the 24 hour, 7 day and 30 day views. 1–90."],
  "monitor.alert_retention_days": ["Resolved alert retention (days)", "Resolved alerts older than this are deleted. 7–365."],
  "monitor.email_alerts": ["Internal email for alerts", "Records intent to email administrators. The SMTP transport is not implemented, so nothing is sent."],
  "monitor.dns_name": ["DNS check name", "One approved host name to resolve each external interval, for example your own domain. Empty disables the check."],
  "monitor.http_targets": ["External endpoint checks", "Up to five approved HTTPS URLs checked with a HEAD request, for example [\"https://your-domain.example/\"]. Empty list disables them."],
  "monitor.external_interval_seconds": ["External check interval (seconds)", "How often DNS and external endpoints are checked. 60–3600; default 300."],
};

function Setting({ ctx, s, reload }) {
  const [value, setValue] = useState(typeof s.value === "object" ? JSON.stringify(s.value, null, 2) : String(s.value));
  const save = (v) => ctx.run(async () => { await ctx.api("settings", { key: s.key, value: v }, "PATCH"); reload(); });
  const [label, help] = META[s.key] || [s.key, ""];
  return (
    <div className="setting">
      <div>
        <b>{label}</b>
        <p className="sub">{help}</p>
        <em className="sub">{s.key} · updated {when(s.updated_at)}{s.updated_by && " by " + s.updated_by}</em>
      </div>
      {typeof s.value === "boolean" ? (
        <label className="switch">
          <input type="checkbox" role="switch" aria-label={label} checked={s.value} onChange={(e) => (!e.target.checked || window.confirm(`Turn on "${label}"?`)) && save(e.target.checked)} />
          <span>{s.value ? "On" : "Off"}</span>
        </label>
      ) : typeof s.value === "number" ? (
        <form onSubmit={(e) => { e.preventDefault(); save(Number(value)); }}><input type="number" aria-label={label} value={value} onChange={(e) => setValue(e.target.value)} /><button className="ghost">Save</button></form>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); try { save(JSON.parse(value)); } catch { alert("Enter valid JSON"); } }}><textarea aria-label={label} value={value} onChange={(e) => setValue(e.target.value)} /><button className="ghost">Save</button></form>
      )}
    </div>
  );
}
export default function Settings({ ctx }) {
  const d = useLoad(() => ctx.api("settings"));
  const groups = [["Research engine", "research."], ["AI", "ai."], ["Reports", "reports."], ["Monitoring", "monitor."]];
  return (
    <>
      <Head eyebrow="SATKAR AI / SETTINGS" title="Settings">
        Changes take effect within a minute and are recorded in the activity log. Secrets such as API keys and database passwords are
        never shown here.
      </Head>
      <State loading={d.loading} error={d.error} onRetry={d.reload}>
        {d.data && groups.map(([title, prefix]) => (
          <Card key={prefix} title={title}>
            {d.data.filter((s) => s.key.startsWith(prefix)).map((s) => <Setting key={s.key + s.updated_at} ctx={ctx} s={s} reload={d.reload} />)}
          </Card>
        ))}
      </State>
      <Card title="Always off in this release">
        <ul className="plain">
          <li>Outreach email, SMS and automated business contact</li>
          <li>Automatic lead import (every lead is added and reviewed manually)</li>
          <li>Public Overpass live requests</li>
          <li>Paid data APIs</li>
        </ul>
      </Card>
    </>
  );
}
