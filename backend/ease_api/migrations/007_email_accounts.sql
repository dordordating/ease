ALTER TABLE ease_users ALTER COLUMN google_subject DROP NOT NULL;
ALTER TABLE ease_users ADD COLUMN email_login TEXT UNIQUE;
ALTER TABLE ease_users ADD COLUMN email_verified_at TIMESTAMPTZ;
ALTER TABLE ease_users ADD COLUMN last_sign_in_at TIMESTAMPTZ;
ALTER TABLE ease_users ADD COLUMN locale TEXT;
ALTER TABLE ease_users ADD COLUMN extension_version TEXT;

CREATE INDEX ease_users_normalized_email ON ease_users (lower(email));

CREATE TABLE ease_email_challenges (
    id UUID PRIMARY KEY,
    email TEXT NOT NULL,
    source_key BYTEA NOT NULL,
    code_digest BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts SMALLINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    used_at TIMESTAMPTZ
);

CREATE INDEX ease_email_challenges_created ON ease_email_challenges (created_at);
CREATE INDEX ease_email_challenges_email ON ease_email_challenges (email, created_at DESC);

CREATE TABLE ease_email_sessions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES ease_users (id) ON DELETE CASCADE,
    refresh_digest BYTEA NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX ease_email_sessions_expiry ON ease_email_sessions (expires_at);

CREATE VIEW ease_user_directory AS
SELECT id, email, name, locale, extension_version, created_at,
    email_verified_at, last_sign_in_at, last_seen_at
FROM ease_users;
