"""Queries for the operator console, kept separate from account data access."""

from datetime import UTC, datetime, time, timedelta
from decimal import Decimal

from psycopg.types.json import Jsonb

from .api_costs import month_bounds
from .db import Database


class LoginThrottled(Exception):
    pass


class AdminStore:
    def __init__(self, database: Database):
        self.database = database

    async def configuration(self) -> dict:
        async with self.database.connection() as conn:
            return await (await conn.execute("""
                SELECT revision, overrides, updated_at FROM ease_ai_settings WHERE singleton
            """)).fetchone()

    async def save_configuration(self, revision: int, overrides: dict, changes: dict) -> dict | None:
        async with self.database.connection() as conn:
            row = await (await conn.execute("""
                UPDATE ease_ai_settings SET revision = revision + 1, overrides = %s, updated_at = clock_timestamp()
                WHERE singleton AND revision = %s RETURNING revision, overrides, updated_at
            """, (Jsonb(overrides), revision))).fetchone()
            if row is not None:
                await conn.execute("""
                    INSERT INTO ease_ai_settings_history (revision, changed_at, changes) VALUES (%s, %s, %s)
                """, (row["revision"], row["updated_at"], Jsonb(changes)))
            return row

    async def configuration_history(self) -> list[dict]:
        async with self.database.connection() as conn:
            return await (await conn.execute("""
                SELECT revision, changed_at, changes FROM ease_ai_settings_history ORDER BY revision DESC LIMIT 20
            """)).fetchall()

    async def reserve_login(self, window_start: datetime, global_bucket: bytes, source_bucket: bytes) -> None:
        async with self.database.connection() as conn:
            for bucket, maximum in ((global_bucket, 48), (source_bucket, 6)):
                reserved = await (await conn.execute("""
                    INSERT INTO ease_admin_login_windows (window_start, bucket, attempts) VALUES (%s, %s, 1)
                    ON CONFLICT (window_start, bucket) DO UPDATE SET attempts = ease_admin_login_windows.attempts + 1
                    WHERE ease_admin_login_windows.attempts < %s RETURNING attempts
                """, (window_start, bucket, maximum))).fetchone()
                if reserved is None:
                    raise LoginThrottled()

    async def create_session(self, token: bytes, until: datetime, previous: bytes | None) -> None:
        async with self.database.connection() as conn:
            if previous is not None:
                await conn.execute("DELETE FROM ease_admin_sessions WHERE token_digest = %s", (previous,))
            await conn.execute("""
                INSERT INTO ease_admin_sessions (token_digest, expires_at) VALUES (%s, %s)
            """, (token, until))

    async def session_expiry(self, token: bytes) -> datetime | None:
        async with self.database.connection() as conn:
            row = await (await conn.execute("""
                SELECT expires_at FROM ease_admin_sessions WHERE token_digest = %s AND expires_at > CURRENT_TIMESTAMP
            """, (token,))).fetchone()
            return row["expires_at"] if row else None

    async def revoke_session(self, token: bytes) -> None:
        async with self.database.connection() as conn:
            await conn.execute("DELETE FROM ease_admin_sessions WHERE token_digest = %s", (token,))

    async def users(self, query: str, language: str, page: int, size: int, sort: str = "active") -> dict:
        now = datetime.now(UTC)
        today = now.date()
        month, _ = month_bounds(now)
        where = """
            WHERE (%(locale)s = '' OR u.locale = %(locale)s)
            AND (%(q)s = '' OR strpos(lower(u.email), lower(%(q)s)) > 0
                OR strpos(lower(coalesce(u.name, '')), lower(%(q)s)) > 0
                OR strpos(coalesce(u.extension_version, ''), %(q)s) > 0)
        """
        filters = {"q": query, "locale": language}
        async with self.database.connection() as conn:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            count = await (await conn.execute("SELECT count(*) AS total FROM ease_users AS u " + where, filters)).fetchone()
            total = count["total"]
            page = min(page, max(1, (total + size - 1) // size))
            params = {**filters, "size": size, "offset": (page - 1) * size, "today": today,
                      "day_start": datetime.combine(today, time.min, UTC), "month": month, "now": now}
            order = "month_usd DESC, u.last_seen_at DESC, u.id" if sort == "cost" else "u.last_seen_at DESC, u.id"
            rows = await (await conn.execute("""
                WITH spending AS (
                    SELECT user_id,
                        sum(cost_usd) FILTER (WHERE started_at >= %(day_start)s) AS today_usd,
                        sum(cost_usd) AS month_usd, count(DISTINCT request_id) AS month_requests,
                        sum(cost_usd) FILTER (WHERE tier <> 'assistant') AS translation_usd,
                        sum(cost_usd) FILTER (WHERE tier = 'assistant') AS assistant_usd,
                        count(*) FILTER (WHERE cost_usd IS NULL) AS pending_costs
                    FROM ease_ai_attempts WHERE started_at >= %(month)s AND started_at <= %(now)s AND user_id IS NOT NULL
                    GROUP BY user_id
                )
                SELECT u.id, u.email, u.name, u.locale, u.extension_version, u.created_at, u.last_sign_in_at,
                    u.last_seen_at, u.email_verified_at IS NOT NULL AS verified_email,
                    COALESCE(d.request_count, 0) AS requests_today,
                    COALESCE(spending.today_usd, 0) AS today_usd, COALESCE(spending.month_usd, 0) AS month_usd,
                    COALESCE(spending.month_requests, 0) AS month_requests, COALESCE(spending.pending_costs, 0) AS pending_costs,
                    COALESCE(spending.translation_usd, 0) AS translation_usd, COALESCE(spending.assistant_usd, 0) AS assistant_usd,
                    EXISTS (SELECT 1 FROM ease_account_workspace_sync AS w WHERE w.user_id = u.id)
                    OR EXISTS (SELECT 1 FROM ease_workspace_sync AS w WHERE w.user_id = u.id) AS has_workspace
                FROM ease_users AS u
                LEFT JOIN ease_translation_user_daily AS d ON d.user_id = u.id AND d.day_utc = %(today)s
                LEFT JOIN spending ON spending.user_id = u.id
            """ + where + f" ORDER BY {order} LIMIT %(size)s OFFSET %(offset)s", params)).fetchall()
            locales = await (await conn.execute("""
                SELECT DISTINCT locale FROM ease_users WHERE locale IS NOT NULL ORDER BY locale LIMIT 32
            """)).fetchall()
        return {"users": rows, "total": total, "page": page, "size": size, "locales": [row["locale"] for row in locales]}

    async def overview(self, days: int) -> dict:
        now = datetime.now(UTC)
        today = now.date()
        first_day = today - timedelta(days=days - 1)
        first_hour = now.replace(minute=0, second=0, microsecond=0) - timedelta(hours=23)
        async with self.database.connection() as conn:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            totals = await (await conn.execute("""
                SELECT
                    COALESCE((SELECT request_count FROM ease_translation_global_daily WHERE day_utc = %s), 0) AS requests,
                    (SELECT count(*) FROM ease_users) AS users,
                    (SELECT count(*) FROM ease_translation_user_daily WHERE day_utc = %s) AS active_users,
                    (SELECT count(*) FROM (
                        SELECT user_id FROM ease_account_workspace_sync UNION SELECT user_id FROM ease_workspace_sync
                    ) AS synced) AS workspaces
            """, (today, today))).fetchone()
            usage = await (await conn.execute("""
                SELECT day_utc, tier, request_count FROM ease_translation_tier_daily
                WHERE day_utc BETWEEN %s AND %s
            """, (first_day, today))).fetchall()
            activity = await (await conn.execute("""
                SELECT service, outcome, sum(requests)::bigint AS requests, sum(total_ms)::bigint AS total_ms,
                    max(last_at) AS last_at
                FROM ease_service_hourly WHERE hour >= %s GROUP BY service, outcome
            """, (first_hour,))).fetchall()

        tiers = dict.fromkeys(("economy", "standard", "premium", "assistant"), 0)
        dates = [first_day + timedelta(days=offset) for offset in range(days)]
        timeline = {day: {"day": day, "translation": 0, "assistant": 0} for day in dates}
        for row in usage:
            day, tier, count = row["day_utc"], row["tier"], row["request_count"]
            timeline[day]["assistant" if tier == "assistant" else "translation"] += count
            if day == today and tier in tiers:
                tiers[tier] = count
        return {"at": now, "totals": totals, "tiers": tiers, "timeline": list(timeline.values()), "activity": activity}

    async def costs(self, period: str) -> dict:
        now = datetime.now(UTC)
        today = now.date()
        month, month_end = month_bounds(now)
        first = month.date() if period == "month" else today - timedelta(days=int(period) - 1)
        first_at = datetime.combine(first, time.min, UTC)
        async with self.database.connection() as conn:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            tracking = await (await conn.execute("""
                SELECT applied_at FROM ease_schema_migrations WHERE version = '009_api_costs.sql'
            """)).fetchone()
            daily = await (await conn.execute("""
                SELECT (started_at AT TIME ZONE 'UTC')::date AS day, tier, COALESCE(served_model, requested_model) AS model,
                    count(*) AS attempts, count(*) FILTER (WHERE outcome = 'ok') AS successes,
                    count(*) FILTER (WHERE fallback) AS fallback_attempts, count(*) FILTER (WHERE cost_usd IS NULL) AS pending,
                    COALESCE(sum(cost_usd), 0) AS usd,
                    COALESCE(sum(reserved_usd) FILTER (WHERE cost_usd IS NULL), 0) AS reserved_usd,
                    COALESCE(sum(cost_usd) FILTER (WHERE fallback), 0) AS fallback_usd
                FROM ease_ai_attempts WHERE started_at >= %s AND started_at <= %s
                GROUP BY 1, 2, 3
            """, (min(first_at, month), now))).fetchall()
            recent = await (await conn.execute("""
                SELECT started_at, finished_at, tier, COALESCE(served_model, requested_model) AS model,
                    fallback, outcome, cost_usd, input_tokens, output_tokens, reconcile_after IS NOT NULL AS reconciling
                FROM ease_ai_attempts WHERE started_at >= %s AND started_at <= %s
                ORDER BY started_at DESC, id LIMIT 20
            """, (first_at, now))).fetchall()

        zero = Decimal(0)
        month_total = {"usd": zero, "reserved_usd": zero, "pending": 0, "attempts": 0}
        today_usd = zero
        timeline = {}
        for offset in range((today - first).days + 1):
            day = first + timedelta(days=offset)
            timeline[day] = {"day": day, "translation": zero, "assistant": zero, "pending": 0}
        models = {}
        metrics = ("usd", "attempts", "successes", "pending", "fallback_attempts", "fallback_usd")
        for row in daily:
            day = row["day"]
            if day >= month.date():
                for key in month_total:
                    month_total[key] += row[key]
            if day == today:
                today_usd += row["usd"]
            if day < first:
                continue
            service = "assistant" if row["tier"] == "assistant" else "translation"
            timeline[day][service] += row["usd"]
            timeline[day]["pending"] += row["pending"]
            group = models.setdefault((row["tier"], row["model"]), {
                "tier": row["tier"], "model": row["model"], **dict.fromkeys(metrics, 0),
            })
            for key in metrics:
                group[key] += row[key]

        since = tracking["applied_at"] if tracking else now
        elapsed = (now - max(since, month)).total_seconds()
        projection = None
        if elapsed >= 3 * 86_400 and month_total["attempts"] > month_total["pending"]:
            remaining = Decimal(int((month_end - now).total_seconds()))
            projection = month_total["usd"] * (1 + remaining / Decimal(int(elapsed)))
        return {"at": now, "tracking_since": since, "month_start": month.date(), "today_usd": today_usd,
                "month": month_total, "projection_usd": projection, "timeline": list(timeline.values()),
                "models": sorted(models.values(), key=lambda row: (-row["usd"], -row["attempts"], row["model"])),
                "recent": recent}

    async def record_activity(self, rows: list[tuple]) -> None:
        async with self.database.connection() as conn:
            async with conn.cursor() as cursor:
                await cursor.executemany("""
                    INSERT INTO ease_service_hourly (hour, service, outcome, requests, total_ms, last_at)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    ON CONFLICT (hour, service, outcome) DO UPDATE SET
                        requests = ease_service_hourly.requests + EXCLUDED.requests,
                        total_ms = ease_service_hourly.total_ms + EXCLUDED.total_ms,
                        last_at = GREATEST(ease_service_hourly.last_at, EXCLUDED.last_at)
                """, rows)

    async def purge(self) -> None:
        async with self.database.connection() as conn:
            await conn.execute("DELETE FROM ease_admin_sessions WHERE expires_at <= CURRENT_TIMESTAMP")
            await conn.execute("DELETE FROM ease_admin_login_windows WHERE window_start < CURRENT_TIMESTAMP - INTERVAL '1 day'")
            await conn.execute("DELETE FROM ease_service_hourly WHERE hour < CURRENT_TIMESTAMP - INTERVAL '32 days'")
