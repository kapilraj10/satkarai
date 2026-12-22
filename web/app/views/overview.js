"use client";
import { Badge, Card, Head, num, Stat, State, Table, useLoad, when } from "../ui";

export default function Overview({ ctx }) {
  const { data, error, loading, reload } = useLoad(() => ctx.api("overview"));
  const c = data?.counts;
  return (
    <>
      <Head eyebrow="SATKAR AI / OVERVIEW" title="Overview">
        Hospitality businesses mapped from processed districts, the sales pipeline and research activity.
      </Head>
      <State loading={loading} error={error} onRetry={reload}>
        {data && (
          <>
            {!data.research_enabled && (
              <div className="banner">
                Autonomous research is <b>disabled</b>. Queued jobs wait until an administrator enables it in{" "}
                <a href="#/settings">Settings</a>.
              </div>
            )}
            <div className="stats">
              <Stat label="Mapped businesses" value={num(c.businesses)} hint={`${c.districts_processed} of ${c.districts_total} districts processed`} />
              <Stat label="Leads in CRM" value={num(c.leads)} hint={`${num(c.pending_review)} awaiting review`} />
              <Stat label="Won" value={num(c.won)} tone="good" />
              <Stat label="Open research jobs" value={num(c.research_open)} />
              <Stat label="Searches this week" value={num(c.searches_week)} />
            </div>
            <div className="grid2">
              <Card title="Mapped businesses by category">
                {data.category_mix.length ? (
                  <ul className="bars">
                    {data.category_mix.map((m) => (
                      <li key={m.category}>
                        <span>{m.category}</span>
                        <i style={{ width: (100 * m.n) / data.category_mix[0].n + "%" }} />
                        <b>{m.n}</b>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="state empty">No district has been processed yet.</div>
                )}
              </Card>
              <Card title="Unread notifications" actions={<a href="#/notifications">All notifications</a>}>
                <Table search={false} rows={data.unread} empty="You are up to date."
                  columns={[{ label: "Level", render: (n) => <Badge>{n.level}</Badge> }, { label: "Title", key: "title" }, { label: "When", render: (n) => when(n.created_at) }]} />
              </Card>
            </div>
            <Card title="Recent research" actions={<a href="#/research">Research Center</a>}>
              <Table search={false} rows={data.recent_research} empty="No research has been queued."
                columns={[
                  { label: "District", key: "district" },
                  { label: "State", render: (j) => <Badge>{j.state}</Badge> },
                  { label: "Progress", render: (j) => j.progress + "% " + (j.step || "") },
                  { label: "Queued", render: (j) => when(j.created_at) },
                  { label: "Error", render: (j) => j.error || "—" },
                ]} />
            </Card>
          </>
        )}
      </State>
    </>
  );
}
