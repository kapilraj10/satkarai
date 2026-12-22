-- VPS monitoring: samples written by the collector service (api/collector.ts), bounded retention,
-- configurable alert rules and alert history. A null metric means "could not be measured", never zero.

-- Raw samples, one per collection interval. Pruned after monitor.raw_retention_hours.
CREATE TABLE monitor_samples(
 at timestamptz PRIMARY KEY,
 metrics jsonb NOT NULL,          -- flat numeric series used by charts, rollups and alerts
 detail jsonb NOT NULL DEFAULT '{}' -- server info, per-core, disks, storage, network, probes, containers
);

-- Five-minute rollups ({key: [avg, max, count]}) for the 24 hour, 7 day and 30 day views.
-- Pruned after monitor.rollup_retention_days.
CREATE TABLE monitor_rollups(
 bucket timestamptz PRIMARY KEY,
 data jsonb NOT NULL
);

CREATE TABLE monitor_alert_rules(
 key text PRIMARY KEY,
 label text NOT NULL,
 description text NOT NULL,
 enabled boolean NOT NULL DEFAULT true,
 threshold double precision,
 unit text NOT NULL DEFAULT '',
 duration_seconds int NOT NULL DEFAULT 0 CHECK (duration_seconds BETWEEN 0 AND 86400),
 severity text NOT NULL CHECK (severity IN ('warning','critical')),
 updated_at timestamptz NOT NULL DEFAULT now(),
 updated_by uuid REFERENCES users
);
INSERT INTO monitor_alert_rules(key,label,description,threshold,unit,duration_seconds,severity) VALUES
 ('cpu_high','High CPU usage','Host CPU utilization above the threshold for the whole duration.',90,'%',300,'warning'),
 ('memory_low','Low available RAM','Host available memory below the threshold (percent of total).',10,'%',120,'critical'),
 ('disk_high','High disk utilization','Any monitored filesystem above the threshold.',85,'%',0,'warning'),
 ('api_latency','High API latency','API health check slower than the threshold, or failing.',1500,'ms',120,'warning'),
 ('container_unhealthy','Unhealthy container','A Satkar AI container is not running or reports unhealthy.',NULL,'',60,'critical'),
 ('database_down','Database connection failure','The collector cannot run a query on PostgreSQL.',NULL,'',30,'critical'),
 ('worker_failure','Worker failure','Research worker heartbeat stale while research is enabled, or research jobs failed in the last hour.',NULL,'',0,'warning'),
 ('unexpected_restart','Unexpected restart','A container restarted on its own (restart count increased) or the server rebooted.',NULL,'',0,'warning');

CREATE TABLE monitor_alerts(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 rule text NOT NULL REFERENCES monitor_alert_rules,
 subject text NOT NULL DEFAULT '',
 severity text NOT NULL CHECK (severity IN ('warning','critical')),
 message text NOT NULL,
 value double precision,
 threshold double precision,
 started_at timestamptz NOT NULL DEFAULT now(),
 resolved_at timestamptz,
 -- Internal administrator email: 'disabled' unless monitor.email_alerts is on. No SMTP transport
 -- exists yet, so an enabled setting records 'not-implemented' and nothing is sent.
 email text NOT NULL DEFAULT 'disabled' CHECK (email IN ('disabled','not-implemented','sent','failed'))
);
CREATE UNIQUE INDEX monitor_alerts_open ON monitor_alerts(rule,subject) WHERE resolved_at IS NULL;
CREATE INDEX ON monitor_alerts(started_at DESC);

INSERT INTO settings(key,value) VALUES
 ('monitor.interval_seconds','30'),
 ('monitor.raw_retention_hours','48'),
 ('monitor.rollup_retention_days','31'),
 ('monitor.alert_retention_days','90'),
 ('monitor.email_alerts','false'),
 ('monitor.dns_name','""'),
 ('monitor.http_targets','[]'),
 ('monitor.external_interval_seconds','300')
ON CONFLICT (key) DO NOTHING;
