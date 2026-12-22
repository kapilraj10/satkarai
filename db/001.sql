CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 email text UNIQUE NOT NULL CHECK(email=lower(email)),
 password_hash text NOT NULL,
 role text NOT NULL CHECK(role IN ('admin','sales','viewer')),
 active boolean NOT NULL DEFAULT true
);
CREATE TABLE sessions (
 digest text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users,
 expires_at timestamptz NOT NULL
);
CREATE INDEX ON sessions(expires_at);
CREATE TABLE leads (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL, city text NOT NULL, address text NOT NULL, source text UNIQUE NOT NULL,

 stage text NOT NULL DEFAULT 'new' CHECK(stage IN ('new','qualified','won','lost')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX hotel_identity ON leads(lower(name),lower(city),lower(address));
CREATE INDEX ON leads(lower(city),created_at DESC);
CREATE TABLE campaigns (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
 channel text NOT NULL CHECK(channel IN ('email','sms')),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','archived')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE campaign_leads (
 campaign_id uuid REFERENCES campaigns, lead_id uuid REFERENCES leads,
 PRIMARY KEY(campaign_id,lead_id)
);
CREATE TABLE consent_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 lead_id uuid NOT NULL REFERENCES leads,
 channel text NOT NULL CHECK(channel IN ('email','sms')),
 purpose text NOT NULL CHECK(purpose='sales'),
 decision text NOT NULL CHECK(decision IN ('granted','revoked')),
 evidence text NOT NULL, actor uuid NOT NULL REFERENCES users,
 recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON consent_events(lead_id,channel,id DESC);
CREATE TABLE audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor uuid NOT NULL REFERENCES users, action text NOT NULL, target text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION immutable_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'history is append-only'; END $$;
CREATE TRIGGER protect_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON audit
FOR EACH STATEMENT EXECUTE FUNCTION immutable_history();
CREATE TRIGGER protect_consent BEFORE UPDATE OR DELETE OR TRUNCATE ON consent_events
FOR EACH STATEMENT EXECUTE FUNCTION immutable_history();
