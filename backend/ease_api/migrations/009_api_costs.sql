CREATE TABLE ease_ai_attempts (
    id UUID PRIMARY KEY,
    request_id UUID NOT NULL,
    user_id UUID REFERENCES ease_users (id) ON DELETE SET NULL,
    tier TEXT NOT NULL CHECK (tier IN ('economy', 'standard', 'premium', 'assistant')),
    requested_model TEXT NOT NULL,
    served_model TEXT,
    fallback BOOLEAN NOT NULL DEFAULT FALSE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    finished_at TIMESTAMPTZ,
    outcome TEXT NOT NULL DEFAULT 'running' CHECK (outcome IN ('running', 'ok', 'error', 'interrupted')),
    generation_id TEXT UNIQUE,
    cost_usd NUMERIC(26,12) CHECK (cost_usd >= 0),
    reserved_usd NUMERIC(26,12) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    reconcile_after TIMESTAMPTZ,
    reconcile_tries SMALLINT NOT NULL DEFAULT 0
);

CREATE INDEX ease_ai_attempts_time ON ease_ai_attempts (started_at DESC);
CREATE INDEX ease_ai_attempts_user_time ON ease_ai_attempts (user_id, started_at DESC);
CREATE INDEX ease_ai_attempts_open ON ease_ai_attempts (started_at) WHERE finished_at IS NULL;
CREATE INDEX ease_ai_attempts_reconcile ON ease_ai_attempts (reconcile_after)
    WHERE cost_usd IS NULL AND generation_id IS NOT NULL AND reconcile_after IS NOT NULL;
