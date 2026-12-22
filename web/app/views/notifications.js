"use client";
import { Badge, Card, Head, State, Table, useLoad, when } from "../ui";

export default function Notifications({ ctx }) {
  const d = useLoad(() => ctx.api("notifications"));
  const read = (ids) => ctx.run(async () => { await ctx.api("notifications/read", ids ? { ids } : {}); d.reload(); ctx.refreshBadge(); });
  return (
    <>
      <Head eyebrow="SATKAR AI / NOTIFICATIONS" title="Notifications"
        actions={<button className="ghost" disabled={!d.data?.unread} onClick={() => read()}>Mark all as read</button>}>
        Research completions and failures, recoveries after restart and scheduled reports.
      </Head>
      <Card>
        <State loading={d.loading} error={d.error} onRetry={d.reload}>
          {d.data && (
            <Table rows={d.data.rows} empty="No notifications yet."
              columns={[
                { label: "", render: (n) => (n.read ? "" : <span className="dot" aria-label="unread" />) },
                { label: "Level", render: (n) => <Badge>{n.level}</Badge> },
                { label: "Notification", render: (n) => <><b>{n.title}</b>{n.body && <div className="sub">{n.body}</div>}</>, text: (n) => n.title + " " + n.body },
                { label: "When", render: (n) => when(n.created_at) },
                { label: "", render: (n) => <div className="rowactions">{n.link && <a href={n.link}>Open</a>}{!n.read && <button className="ghost" onClick={() => read([n.id])}>Mark read</button>}</div> },
              ]} />
          )}
        </State>
      </Card>
    </>
  );
}
