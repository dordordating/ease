CREATE TABLE ease_ai_settings (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
    overrides JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(overrides) = 'object'),
    updated_at TIMESTAMPTZ
);

INSERT INTO ease_ai_settings (singleton) VALUES (TRUE);

CREATE TABLE ease_ai_settings_history (
    revision BIGINT PRIMARY KEY,
    changed_at TIMESTAMPTZ NOT NULL,
    changes JSONB NOT NULL CHECK (jsonb_typeof(changes) = 'object')
);

CREATE TABLE ease_admin_sessions (
    token_digest BYTEA PRIMARY KEY CHECK (octet_length(token_digest) = 32),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX ease_admin_sessions_expiry ON ease_admin_sessions (expires_at);

CREATE TABLE ease_admin_login_windows (
    window_start TIMESTAMPTZ NOT NULL,
    bucket BYTEA NOT NULL CHECK (octet_length(bucket) = 32),
    attempts INTEGER NOT NULL CHECK (attempts > 0),
    PRIMARY KEY (window_start, bucket)
);

CREATE TABLE ease_service_hourly (
    hour TIMESTAMPTZ NOT NULL,
    service TEXT NOT NULL CHECK (service IN ('translation', 'assistant', 'accounts', 'sync', 'markets', 'mail')),
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'limited', 'rejected', 'busy', 'aborted')),
    requests BIGINT NOT NULL CHECK (requests > 0),
    total_ms BIGINT NOT NULL CHECK (total_ms >= 0),
    last_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (hour, service, outcome)
);

CREATE INDEX ease_users_recent ON ease_users (last_seen_at DESC, id);
CREATE INDEX ease_translation_user_day ON ease_translation_user_daily (day_utc);
