BEGIN;
-- Serializes repeatable schema installation across concurrent deploys.
SELECT pg_advisory_xact_lock(827088783024260144);
CREATE TABLE IF NOT EXISTS ai_credit_wallets (
  user_id text PRIMARY KEY,
  balance bigint NOT NULL DEFAULT 0,
  held bigint NOT NULL DEFAULT 0 CHECK (held >= 0)
);
CREATE TABLE IF NOT EXISTS ai_credit_topups (
  payment_ref text PRIMARY KEY,
  user_id text NOT NULL REFERENCES ai_credit_wallets(user_id),
  amount bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai_credit_requests (
  user_id text NOT NULL REFERENCES ai_credit_wallets(user_id),
  request_id text NOT NULL,
  reserved bigint NOT NULL CHECK (reserved > 0),
  markup_bps integer NOT NULL CHECK (markup_bps BETWEEN 0 AND 100000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','settled','released')),
  provider_ref text UNIQUE,
  provider_cost bigint CHECK (provider_cost >= 0),
  charge bigint CHECK (charge >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (user_id, request_id)
);
ALTER TABLE ai_credit_requests ADD COLUMN IF NOT EXISTS billing_key text;
ALTER TABLE ai_credit_requests ADD COLUMN IF NOT EXISTS upstream_id text;
CREATE INDEX IF NOT EXISTS ai_credit_requests_pending ON ai_credit_requests(created_at, user_id, request_id)
  WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS ai_token_wallets (
  user_id text PRIMARY KEY,
  balance bigint NOT NULL DEFAULT 0,
  held bigint NOT NULL DEFAULT 0 CHECK (held >= 0)
);
CREATE TABLE IF NOT EXISTS ai_token_grants (
  payment_ref text PRIMARY KEY,
  user_id text NOT NULL REFERENCES ai_token_wallets(user_id),
  amount bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai_token_requests (
  user_id text NOT NULL REFERENCES ai_token_wallets(user_id),
  request_id text NOT NULL,
  reserved bigint NOT NULL CHECK (reserved > 0),
  markup_bps integer NOT NULL CHECK (markup_bps BETWEEN 0 AND 100000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','settled','released')),
  provider_ref text UNIQUE,
  billing_key text,
  upstream_id text,
  provider_cost bigint CHECK (provider_cost >= 0),
  charge bigint CHECK (charge >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (user_id, request_id)
);
CREATE INDEX IF NOT EXISTS ai_token_requests_pending ON ai_token_requests(created_at, user_id, request_id)
  WHERE status = 'pending';
COMMIT;
