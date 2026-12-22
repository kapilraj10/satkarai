-- AI provider reliability: priority and approval, fallback chain, atomic budget reservations,
-- token limits, timeouts, bounded retries, circuit breakers, rate-limit state and cost provenance.
ALTER TABLE ai_providers
 ADD COLUMN priority int NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
 -- An administrator confirms the provider's terms, billing and data processing were reviewed.
 ADD COLUMN approved boolean NOT NULL DEFAULT false,
 ADD COLUMN approved_by uuid REFERENCES users,
 ADD COLUMN approved_at timestamptz,
 -- Confirmed no-charge (self-hosted or a free plan with billing disabled). Only such providers,
 -- with zero prices, may run while zero-cost mode is on.
 ADD COLUMN no_charge boolean NOT NULL DEFAULT false,
 ADD COLUMN timeout_ms int NOT NULL DEFAULT 30000 CHECK (timeout_ms BETWEEN 2000 AND 120000),
 ADD COLUMN max_retries int NOT NULL DEFAULT 1 CHECK (max_retries BETWEEN 0 AND 2),
 ADD COLUMN max_input_chars int NOT NULL DEFAULT 4000 CHECK (max_input_chars BETWEEN 500 AND 20000),
 ADD COLUMN daily_token_limit int CHECK (daily_token_limit >= 0),
 ADD COLUMN monthly_token_limit int CHECK (monthly_token_limit >= 0),
 ADD COLUMN consecutive_failures int NOT NULL DEFAULT 0,
 ADD COLUMN breaker_open_until timestamptz,
 ADD COLUMN rate_limited_until timestamptz,
 ADD COLUMN last_error text,
 ADD COLUMN last_error_at timestamptz,
 ADD COLUMN last_success_at timestamptz,
 ADD COLUMN last_test_at timestamptz,
 ADD COLUMN last_test_ok boolean,
 ADD COLUMN last_test_message text;
-- Providers enabled before this release were enabled by an administrator: they stay approved.
UPDATE ai_providers SET approved = true, approved_at = updated_at, approved_by = updated_by WHERE enabled;

ALTER TABLE ai_usage DROP CONSTRAINT ai_usage_status_check;
ALTER TABLE ai_usage
 ADD CONSTRAINT ai_usage_status_check CHECK (status IN ('reserved','ok','error','invalid','blocked')),
 ADD COLUMN request_id uuid,
 -- Worst-case amount held while a request is in flight; released when the request finishes.
 ADD COLUMN reserved_usd numeric(12,6) NOT NULL DEFAULT 0,
 ADD COLUMN reserved_tokens int NOT NULL DEFAULT 0,
 -- provider-reported: cost returned by the provider; calculated: provider-reported tokens x configured
 -- prices; estimated: no usage reported (for example a timeout), the reservation is charged; none: no cost.
 ADD COLUMN cost_basis text NOT NULL DEFAULT 'none'
  CHECK (cost_basis IN ('none','estimated','calculated','provider-reported')),
 ADD COLUMN error_kind text,
 ADD COLUMN latency_ms int,
 ADD COLUMN attempts int NOT NULL DEFAULT 1,
 ADD COLUMN fields text[];
UPDATE ai_usage SET cost_basis = 'calculated' WHERE status = 'ok';
CREATE INDEX ai_usage_open ON ai_usage(provider) WHERE status = 'reserved';

INSERT INTO settings(key,value) VALUES
 ('ai.zero_cost_mode','true'),
 ('ai.share_business_names','false')
ON CONFLICT (key) DO NOTHING;
