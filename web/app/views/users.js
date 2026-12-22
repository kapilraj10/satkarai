"use client";
import { useState } from "react";
import { Badge, Card, Field, Head, State, Table, useLoad, when } from "../ui";

export default function Users({ ctx }) {
  const d = useLoad(() => ctx.api("users"));
  const [f, setF] = useState({ email: "", password: "", role: "viewer" });
  const update = (u, body, question) => (!question || window.confirm(question)) && ctx.run(async () => { await ctx.api("users/" + u.id, body, "PATCH"); d.reload(); });
  const reset = (u) => {
    const password = window.prompt(`New password for ${u.email} (12 to 128 characters). Their sessions will end.`);
    if (password) update(u, { password });
  };
  return (
    <>
      <Head eyebrow="SATKAR AI / USER MANAGEMENT" title="User Management">
        Roles: <b>admin</b> (everything), <b>sales</b> (leads, discovery, reports), <b>viewer</b> (read only). Changing a role, password
        or status ends that user's sessions. At least one active admin always remains.
      </Head>
      <Card>
        <State loading={d.loading} error={d.error} onRetry={d.reload}>
          {d.data && (
            <Table rows={d.data} label="users"
              columns={[
                { label: "User", render: (u) => <><b>{u.email}</b>{u.email === ctx.email && <span className="sub"> (you)</span>}</>, text: (u) => u.email },
                { label: "Role", render: (u) => (
                  <select aria-label={"Role for " + u.email} value={u.role} disabled={u.email === ctx.email} onChange={(e) => update(u, { role: e.target.value }, `Change ${u.email} to ${e.target.value}?`)}>
                    <option>admin</option><option>sales</option><option>viewer</option>
                  </select>) },
                { label: "Status", render: (u) => <Badge tone={u.active ? "good" : "muted"}>{u.active ? "active" : "deactivated"}</Badge> },
                { label: "Last sign-in", render: (u) => when(u.last_login_at) },
                { label: "Sessions", key: "sessions" },
                { label: "Created", render: (u) => when(u.created_at) },
                { label: "Actions", render: (u) => u.email !== ctx.email && (
                  <div className="rowactions">
                    <button className="ghost" onClick={() => reset(u)}>Reset password</button>
                    <button className={"ghost " + (u.active ? "danger" : "")} onClick={() => update(u, { active: !u.active }, `${u.active ? "Deactivate" : "Reactivate"} ${u.email}?`)}>{u.active ? "Deactivate" : "Reactivate"}</button>
                  </div>) },
              ]} />
          )}
        </State>
        <details className="create">
          <summary>Add user</summary>
          <form className="formrow" onSubmit={(e) => { e.preventDefault(); ctx.run(async () => { await ctx.api("users", f); setF({ email: "", password: "", role: "viewer" }); d.reload(); }); }}>
            <Field label="Email"><input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
            <Field label="Initial password" hint="12 to 128 characters; share it securely"><input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
            <Field label="Role"><select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option>viewer</option><option>sales</option><option>admin</option></select></Field>
            <button disabled={ctx.busy}>Create user</button>
          </form>
        </details>
      </Card>
    </>
  );
}
