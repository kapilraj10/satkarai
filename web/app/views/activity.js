"use client";
import { useState } from "react";
import { Card, Head, Pager, State, Table, qs, useLoad, when } from "../ui";

export default function Activity({ ctx }) {
  const [action, setAction] = useState(""), [actor, setActor] = useState(""), [applied, apply] = useState({}), [page, setPage] = useState(1);
  const query = qs({ ...applied, page, size: 50 });
  const d = useLoad(() => ctx.api("activity?" + query), [query]);
  return (
    <>
      <Head eyebrow="SATKAR AI / ACTIVITY LOGS" title="Activity Logs"
        actions={<button className="ghost" onClick={() => ctx.download("activity?" + qs({ ...applied, format: "csv" }), "activity.csv")}>Export CSV</button>}>
        {ctx.admin ? "Every change made through the platform. The log is append-only." : "Your own actions. Administrators see everyone's."}
      </Head>
      <Card>
        <form className="filters" onSubmit={(e) => { e.preventDefault(); apply({ action, ...(ctx.admin && { actor }) }); setPage(1); }}>
          <input placeholder="Action starts with (e.g. lead., research.)" value={action} onChange={(e) => setAction(e.target.value)} />
          {ctx.admin && <input type="email" placeholder="User email" value={actor} onChange={(e) => setActor(e.target.value)} />}
          <button className="ghost">Filter</button>
        </form>
        <State loading={d.loading} error={d.error} onRetry={d.reload}>
          {d.data && (
            <>
              <Table search={false} size={50} rows={d.data.rows} empty="No activity matches."
                columns={[{ label: "When", render: (a) => when(a.recorded_at) }, { label: "User", key: "actor" }, { label: "Action", key: "action" }, { label: "Target", render: (a) => <code>{a.target}</code> }]} />
              <Pager page={page} total={d.data.total} size={50} onPage={setPage} />
            </>
          )}
        </State>
      </Card>
      {ctx.admin && d.data?.datasets?.length > 0 && (
        <Card title="Dataset operations">
          <Table search={false} rows={d.data.datasets}
            columns={[{ label: "Started", render: (g) => when(g.started) }, { label: "Operation", key: "operation" }, { label: "District", key: "district" }, { label: "Status", key: "status" }]} />
        </Card>
      )}
    </>
  );
}
