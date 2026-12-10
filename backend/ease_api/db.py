"""PostgreSQL persistence for users, quotas, workspaces and assistant history."""

from asyncio import Lock, timeout
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from hmac import compare_digest
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

from psycopg import Error, sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

_MIGRATIONS = Path(__file__).with_name("migrations")
_MIGRATION_LOCK = int.from_bytes(b"ease_api", "big")
_EMAIL_DELIVERY_LOCK = int.from_bytes(b"ease_otp", "big")
MAX_WORKSPACE_SYNC_REVISION = 2**53 - 1


@dataclass(frozen=True, slots=True)
class User:
    id: UUID
    email: str
    name: str | None
    created_at: datetime
    last_seen_at: datetime


@dataclass(frozen=True, slots=True)
class EmailAccountSession:
    id: UUID
    user_id: UUID
    workspace_id: str
    email: str
    name: str | None


class EmailSignInRequired(Exception):
    pass


@dataclass(frozen=True, slots=True)
class WorkspaceSnapshot:
    revision: int
    salt: bytes
    iv: bytes
    ciphertext: bytes


class QuotaExceeded(Exception):
    def __init__(self, scope: Literal["global", "user"]) -> None:
        self.scope = scope
        super().__init__(f"{scope} translation limit exceeded")


class Database:
    def __init__(self, database_url: str) -> None:
        self._database_url = database_url
        self._lifecycle = Lock()
        self._pool: AsyncConnectionPool | None = None

    async def open(self) -> None:
        async with self._lifecycle:
            if self._pool is not None:
                return
            pool = AsyncConnectionPool(
                self._database_url, min_size=1, max_size=10, open=False,
                kwargs={"row_factory": dict_row}, timeout=10, name="ease-api",
            )
            try:
                await pool.open(wait=True)
                await self._migrate(pool)
            except BaseException:
                await pool.close()
                raise
            self._pool = pool

    async def close(self) -> None:
        async with self._lifecycle:
            pool, self._pool = self._pool, None
            if pool is not None:
                await pool.close()

    async def check(self) -> bool:
        pool = self._pool
        if pool is None:
            return False
        try:
            async with timeout(3), pool.connection() as connection:
                await connection.execute("SELECT 1")
        except (Error, TimeoutError):
            return False
        return True

    def _open_pool(self) -> AsyncConnectionPool:
        if self._pool is None:
            raise RuntimeError("Database pool is not open")
        return self._pool

    def connection(self):
        return self._open_pool().connection()

    @staticmethod
    async def _migrate(pool: AsyncConnectionPool) -> None:
        paths = sorted(_MIGRATIONS.glob("*.sql"))
        if not paths:
            raise RuntimeError("No database migrations found")

        # The transaction-scoped lock serializes startup across service instances.
        async with pool.connection() as connection:
            await connection.execute("SELECT pg_advisory_xact_lock(%s)", (_MIGRATION_LOCK,))
            await connection.execute("""
                CREATE TABLE IF NOT EXISTS ease_schema_migrations (
                    version TEXT PRIMARY KEY,
                    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
                )
            """)
            rows = await connection.execute("SELECT version FROM ease_schema_migrations")
            applied = {row["version"] for row in await rows.fetchall()}
            for path in paths:
                if path.name in applied:
                    continue
                await connection.execute(path.read_text(encoding="utf-8"))
                await connection.execute(
                    "INSERT INTO ease_schema_migrations (version) VALUES (%s)", (path.name,),
                )

    async def upsert_user(self, subject: str, email: str, name: str | None) -> User:
        async with self._open_pool().connection() as connection:
            await connection.execute("SELECT pg_advisory_xact_lock(hashtextextended(lower(%s), 47))", (email,))
            existing = await connection.execute("""
                SELECT 1 FROM ease_users WHERE email_login = lower(%s) AND google_subject IS DISTINCT FROM %s
            """, (email, subject))
            if await existing.fetchone():
                raise EmailSignInRequired()
            cursor = await connection.execute("""
                INSERT INTO ease_users (id, google_subject, email, name)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (google_subject) DO UPDATE SET
                    email = CASE WHEN ease_users.email_login IS NULL THEN EXCLUDED.email ELSE ease_users.email END,
                    name = EXCLUDED.name,
                    last_seen_at = GREATEST(ease_users.last_seen_at, CURRENT_TIMESTAMP)
                RETURNING id, email, name, created_at, last_seen_at
            """, (uuid4(), subject, email, name))
            row = await cursor.fetchone()
            if row is None:
                raise RuntimeError("User upsert returned no row")
            return User(**row)

    async def get_user(self, id: UUID) -> User | None:
        async with self._open_pool().connection() as connection:
            cursor = await connection.execute("""
                SELECT id, email, name, created_at, last_seen_at
                FROM ease_users
                WHERE id = %s
            """, (id,))
            row = await cursor.fetchone()
            return User(**row) if row is not None else None

    async def create_email_challenge(self, challenge: UUID, email: str, source: bytes, code: bytes) -> int:
        async with self._open_pool().connection() as connection:
            await connection.execute("SELECT pg_advisory_xact_lock(%s)", (_EMAIL_DELIVERY_LOCK,))
            counts = await connection.execute("""
                SELECT count(*) AS total, count(*) FILTER (WHERE source_key = %s) AS source,
                    count(*) FILTER (WHERE email = %s) AS email,
                    ceil(extract(epoch FROM max(created_at) FILTER (WHERE email = %s)
                         + INTERVAL '60 seconds' - CURRENT_TIMESTAMP))::int AS cooldown
                FROM ease_email_challenges WHERE created_at > CURRENT_TIMESTAMP - INTERVAL '1 hour'
            """, (source, email, email))
            row = await counts.fetchone()
            if row["total"] >= 240 or row["source"] >= 60 or row["email"] >= 5:
                return 3_600
            if (row["cooldown"] or 0) > 0:
                return row["cooldown"]
            await connection.execute("""
                UPDATE ease_email_challenges SET used_at = CURRENT_TIMESTAMP
                WHERE email = %s AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP
            """, (email,))
            await connection.execute("""
                INSERT INTO ease_email_challenges (id, email, source_key, code_digest, expires_at)
                VALUES (%s, %s, %s, %s, CURRENT_TIMESTAMP + INTERVAL '10 minutes')
            """, (challenge, email, source, code))
            return 0

    async def verify_email_challenge(
        self, challenge: UUID, code: bytes, refresh: bytes, locale: str, version: str,
    ) -> tuple[str | None, EmailAccountSession | None]:
        async with self._open_pool().connection() as connection:
            found = await connection.execute("""
                SELECT email, code_digest, attempts,
                    used_at IS NULL AND expires_at > clock_timestamp() AND attempts < 5 AS valid
                FROM ease_email_challenges WHERE id = %s FOR UPDATE
            """, (challenge,))
            row = await found.fetchone()
            if not row or not row["valid"]:
                return "email_code_expired", None
            if not compare_digest(row["code_digest"], code):
                await connection.execute("UPDATE ease_email_challenges SET attempts = attempts + 1 WHERE id = %s", (challenge,))
                return ("email_code_expired" if row["attempts"] == 4 else "email_code_invalid"), None
            email = row["email"]
            await connection.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 47))", (email,))
            linked = await connection.execute("SELECT id FROM ease_users WHERE email_login = %s FOR UPDATE", (email,))
            user = await linked.fetchone()
            if not user:
                legacy = await connection.execute("""
                    SELECT id FROM ease_users WHERE lower(email) = %s AND email_login IS NULL
                    ORDER BY id LIMIT 2 FOR UPDATE
                """, (email,))
                matches = await legacy.fetchall()
                if len(matches) > 1:
                    await connection.execute("UPDATE ease_email_challenges SET used_at = CURRENT_TIMESTAMP WHERE id = %s", (challenge,))
                    return "email_account_conflict", None
                user = matches[0] if matches else {"id": uuid4()}
                if not matches:
                    await connection.execute("INSERT INTO ease_users (id, email) VALUES (%s, %s)", (user["id"], email))
            session = uuid4()
            saved = await connection.execute("""
                UPDATE ease_users SET email_login = %s,
                    email_verified_at = COALESCE(email_verified_at, CURRENT_TIMESTAMP),
                    last_sign_in_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP,
                    locale = %s, extension_version = %s
                WHERE id = %s
                RETURNING id AS user_id, COALESCE(google_subject, id::text) AS workspace_id, email_login AS email, name
            """, (email, locale, version, user["id"]))
            await connection.execute("""
                INSERT INTO ease_email_sessions (id, user_id, refresh_digest, expires_at)
                VALUES (%s, %s, %s, CURRENT_TIMESTAMP + INTERVAL '30 days')
            """, (session, user["id"], refresh))
            await connection.execute("UPDATE ease_email_challenges SET used_at = CURRENT_TIMESTAMP WHERE id = %s", (challenge,))
            return None, EmailAccountSession(id=session, **await saved.fetchone())

    async def refresh_email_session(self, refresh: bytes, locale: str, version: str) -> EmailAccountSession | None:
        async with self._open_pool().connection() as connection:
            saved = await connection.execute("""
                UPDATE ease_users AS u SET last_seen_at = CURRENT_TIMESTAMP, locale = %s, extension_version = %s
                FROM ease_email_sessions AS s WHERE s.user_id = u.id AND s.refresh_digest = %s AND s.expires_at > CURRENT_TIMESTAMP
                RETURNING s.id, u.id AS user_id, COALESCE(u.google_subject, u.id::text) AS workspace_id, u.email_login AS email, u.name
            """, (locale, version, refresh))
            row = await saved.fetchone()
            return EmailAccountSession(**row) if row else None

    async def revoke_email_session(self, refresh: bytes) -> None:
        async with self._open_pool().connection() as connection:
            await connection.execute("DELETE FROM ease_email_sessions WHERE refresh_digest = %s", (refresh,))

    async def get_user_for_email_session(self, user_id: UUID, session_id: UUID) -> User | None:
        async with self._open_pool().connection() as connection:
            saved = await connection.execute("""
                SELECT u.id, u.email, u.name, u.created_at, u.last_seen_at
                FROM ease_email_sessions AS s JOIN ease_users AS u ON u.id = s.user_id
                WHERE s.id = %s AND u.id = %s AND s.expires_at > CURRENT_TIMESTAMP
            """, (session_id, user_id))
            row = await saved.fetchone()
            return User(**row) if row else None

    async def purge_email_auth(self) -> None:
        async with self._open_pool().connection() as connection:
            await connection.execute("DELETE FROM ease_email_challenges WHERE created_at < CURRENT_TIMESTAMP - INTERVAL '1 day'")
            await connection.execute("DELETE FROM ease_email_sessions WHERE expires_at <= CURRENT_TIMESTAMP")

    async def begin_assistant_request(
        self, user_id: UUID, request_id: UUID, locale: str, source_count: int,
    ) -> bool:
        async with self._open_pool().connection() as connection:
            cursor = await connection.execute("""
                INSERT INTO ease_assistant_requests (user_id, request_id, locale, source_count)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (user_id, request_id) DO NOTHING
            """, (user_id, request_id, locale, source_count))
            return cursor.rowcount == 1

    async def complete_assistant_request(
        self, user_id: UUID, request_id: UUID, prompt: str, answer: str, execution: dict, category: str,
        actions: Sequence[dict] = (),
    ) -> bool:
        guide = execution["guide"]
        model = execution["model"]
        async with self._open_pool().connection() as connection:
            await connection.execute("""
                INSERT INTO ease_assistant_models (name) VALUES (%s) ON CONFLICT (name) DO NOTHING
            """, (model,))
            await connection.execute("""
                INSERT INTO ease_assistant_guides (name, version) VALUES (%s, %s)
                ON CONFLICT (name, version) DO NOTHING
            """, (guide["id"], guide["version"]))
            row = await connection.execute("""
                UPDATE ease_assistant_requests SET completed_at = CURRENT_TIMESTAMP,
                    model_id = (SELECT id FROM ease_assistant_models WHERE name = %s),
                    guide_id = (SELECT id FROM ease_assistant_guides WHERE name = %s AND version = %s),
                    used_fallback = %s, category = %s
                WHERE user_id = %s AND request_id = %s AND completed_at IS NULL AND expires_at > CURRENT_TIMESTAMP
            """, (model, guide["id"], guide["version"], execution["fallback"], category, user_id, request_id))
            if row.rowcount:
                await connection.execute("""
                    INSERT INTO ease_assistant_messages (user_id, request_id, role, body)
                    VALUES (%s, %s, 'prompt', %s), (%s, %s, 'answer', %s)
                """, (user_id, request_id, prompt.replace("\0", "\ufffd"), user_id, request_id, answer.replace("\0", "\ufffd")))
                if actions:
                    await connection.cursor().executemany("""
                        INSERT INTO ease_assistant_actions (user_id, request_id, position, kind, payload)
                        VALUES (%s, %s, %s, %s, %s)
                    """, [
                        (user_id, request_id, position, action["kind"], Jsonb({key: value for key, value in action.items() if key != "kind"}))
                        for position, action in enumerate(actions, start=1)
                    ])
            return True

    async def delete_assistant_history(self, user_id: UUID, request_id: UUID | None = None, *, pending=False) -> None:
        async with self._open_pool().connection() as connection:
            if request_id is None:
                await connection.execute("DELETE FROM ease_assistant_requests WHERE user_id = %s", (user_id,))
            elif pending:
                await connection.execute("""
                    DELETE FROM ease_assistant_requests WHERE user_id = %s AND request_id = %s AND completed_at IS NULL
                """, (user_id, request_id))
            else:
                await connection.execute("""
                    DELETE FROM ease_assistant_requests WHERE user_id = %s AND request_id = %s
                """, (user_id, request_id))

    async def rate_assistant_request(self, user_id: UUID, request_id: UUID, value: str) -> None:
        async with self._open_pool().connection() as connection:
            await connection.execute("""
                UPDATE ease_assistant_requests SET feedback = %s
                WHERE user_id = %s AND request_id = %s AND completed_at IS NOT NULL AND expires_at > CURRENT_TIMESTAMP
            """, (value, user_id, request_id))

    async def purge_assistant_history(self) -> None:
        async with self._open_pool().connection() as connection:
            await connection.execute("DELETE FROM ease_assistant_requests WHERE expires_at <= CURRENT_TIMESTAMP")

    async def get_workspace_sync(self, user_id: UUID, *, automatic: bool = False) -> WorkspaceSnapshot | None:
        table = sql.Identifier("ease_account_workspace_sync" if automatic else "ease_workspace_sync")
        async with self._open_pool().connection() as connection:
            cursor = await connection.execute(sql.SQL("""
                SELECT revision, salt, iv, ciphertext
                FROM {}
                WHERE user_id = %s
            """).format(table), (user_id,))
            row = await cursor.fetchone()
            return WorkspaceSnapshot(**row) if row else None

    async def legacy_workspace_revision(self, user_id: UUID) -> int:
        async with self._open_pool().connection() as connection:
            cursor = await connection.execute("SELECT revision FROM ease_workspace_sync WHERE user_id = %s", (user_id,))
            row = await cursor.fetchone()
            return row["revision"] if row else 0

    async def put_workspace_sync(
        self, user_id: UUID, revision: int, salt: bytes, iv: bytes, ciphertext: bytes, *,
        automatic: bool = False, legacy_revision: int = 0,
    ) -> int | None:
        if revision >= MAX_WORKSPACE_SYNC_REVISION:
            return None
        table = sql.Identifier("ease_account_workspace_sync" if automatic else "ease_workspace_sync")
        async with self._open_pool().connection() as connection:
            if not automatic or revision == 0:
                # Serialize the first account sync with writes from an older extension.
                await connection.execute("SELECT id FROM ease_users WHERE id = %s FOR UPDATE", (user_id,))
                if automatic:
                    legacy = await connection.execute("SELECT revision FROM ease_workspace_sync WHERE user_id = %s", (user_id,))
                    previous = await legacy.fetchone()
                    if legacy_revision != (previous["revision"] if previous else 0):
                        return None
                else:
                    current = await connection.execute("SELECT 1 FROM ease_account_workspace_sync WHERE user_id = %s", (user_id,))
                    if await current.fetchone():
                        return None
            if revision == 0:
                cursor = await connection.execute(sql.SQL("""
                    INSERT INTO {} (user_id, revision, salt, iv, ciphertext)
                    VALUES (%s, 1, %b, %b, %b)
                    ON CONFLICT (user_id) DO NOTHING
                    RETURNING revision
                """).format(table), (user_id, salt, iv, ciphertext))
            else:
                cursor = await connection.execute(sql.SQL("""
                    UPDATE {}
                    SET revision = revision + 1, salt = %b, iv = %b, ciphertext = %b
                    WHERE user_id = %s AND revision = %s
                    RETURNING revision
                """).format(table), (salt, iv, ciphertext, user_id, revision))
            row = await cursor.fetchone()
            return row["revision"] if row else None

    async def reserve_translation(
        self, user_id: UUID, tier: str, user_daily_limit: int, global_daily_limit: int
    ) -> None:
        if global_daily_limit <= 0:
            raise QuotaExceeded("global")

        # Every reservation locks the global row first. An exhausted user quota
        # rolls back the global increment when this connection scope exits.
        async with self._open_pool().connection() as connection:
            global_counter = await connection.execute("""
                INSERT INTO ease_translation_global_daily (day_utc, request_count)
                VALUES ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, 1)
                ON CONFLICT (day_utc) DO UPDATE
                    SET request_count = ease_translation_global_daily.request_count + 1
                    WHERE ease_translation_global_daily.request_count < %s
                RETURNING day_utc
            """, (global_daily_limit,))
            global_row = await global_counter.fetchone()
            if global_row is None:
                raise QuotaExceeded("global")
            if user_daily_limit <= 0:
                raise QuotaExceeded("user")

            day_utc = global_row["day_utc"]
            user_counter = await connection.execute("""
                INSERT INTO ease_translation_user_daily (user_id, day_utc, request_count)
                VALUES (%s, %s, 1)
                ON CONFLICT (user_id, day_utc) DO UPDATE
                    SET request_count = ease_translation_user_daily.request_count + 1
                    WHERE ease_translation_user_daily.request_count < %s
                RETURNING request_count
            """, (user_id, day_utc, user_daily_limit))
            if await user_counter.fetchone() is None:
                raise QuotaExceeded("user")

            await connection.execute("""
                INSERT INTO ease_translation_tier_daily (day_utc, tier, request_count)
                VALUES (%s, %s, 1)
                ON CONFLICT (day_utc, tier) DO UPDATE
                    SET request_count = ease_translation_tier_daily.request_count + 1
            """, (day_utc, tier))
