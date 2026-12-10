"""Record OpenRouter attempts without keeping the contents of AI requests."""

import asyncio
import json
import logging
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_CEILING, Decimal, InvalidOperation
from time import monotonic
from uuid import UUID, uuid4

import httpx
from psycopg import Error as DatabaseError
from psycopg_pool import PoolTimeout

from .db import Database
from .settings import AISettings, OPENROUTER_MODEL


MODELS_URL = "https://openrouter.ai/api/v1/models"
GENERATION_URL = "https://openrouter.ai/api/v1/generation"
GENERATION_ID = re.compile(r"gen-[A-Za-z0-9_.:-]{1,155}")
BUDGET_LOCK = int.from_bytes(b"ease_usd", "big")
USD_QUANTUM = Decimal("0.000000000001")
LOGGER = logging.getLogger("uvicorn.error")


class BudgetExceeded(Exception):
    pass


class CostAccountingUnavailable(Exception):
    pass


def amount(value: object) -> Decimal | None:
    if type(value) not in (int, float, str, Decimal):
        return None
    text = str(value)
    if len(text) > 64:
        return None
    try:
        result = Decimal(text)
        return result if result.is_finite() and 0 <= result <= 100_000_000 else None
    except InvalidOperation:
        return None


def tokens(value: object) -> int | None:
    return value if type(value) is int and 0 <= value <= 2_147_483_647 else None


def reported_model(value: object) -> str | None:
    return value if isinstance(value, str) and len(value) <= 160 and OPENROUTER_MODEL.fullmatch(value) else None


def month_bounds(at: datetime) -> tuple[datetime, datetime]:
    start = at.astimezone(UTC).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return start, (start + timedelta(days=32)).replace(day=1)


@dataclass(slots=True)
class ProviderAttempt:
    id: UUID
    generation_id: str | None = None
    served_model: str | None = None
    cost: Decimal | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    outcome: str = "error"

    def observe(self, packet: dict) -> bool:
        generation = packet.get("id")
        if isinstance(generation, str) and GENERATION_ID.fullmatch(generation):
            self.generation_id = self.generation_id or generation
        self.served_model = reported_model(packet.get("model")) or self.served_model
        usage = packet.get("usage")
        if not isinstance(usage, dict):
            return False
        cost = amount(usage.get("cost"))
        for field, value in (("cost", cost), ("input_tokens", tokens(usage.get("prompt_tokens"))),
                             ("output_tokens", tokens(usage.get("completion_tokens")))):
            if value is not None:
                setattr(self, field, value)
        return cost is not None


async def observe_error_receipt(response: httpx.Response, attempt: ProviderAttempt | None) -> None:
    if attempt is None:
        return
    try:
        buffer = bytearray()
        async with asyncio.timeout(0.5):
            async for block in response.aiter_bytes(chunk_size=4096):
                if len(buffer) + len(block) > 16 * 1024:
                    return
                buffer.extend(block)
        packet = json.loads(buffer, parse_float=Decimal)
        if isinstance(packet, dict):
            attempt.observe(packet)
    except (httpx.RequestError, ValueError, RecursionError, TimeoutError):
        pass


class APICosts:
    def __init__(self, database: Database, client: httpx.AsyncClient, api_key: str):
        self.database = database
        self.client = client
        self.api_key = api_key
        self._catalog: dict[str, dict] = {}
        self._catalog_until = 0.0
        self._catalog_lock = asyncio.Lock()
        self._writes: set[asyncio.Task] = set()

    def request(self, user_id: UUID, tier: str, values: AISettings):
        return CostRequest(self, user_id, tier, values)

    async def close(self) -> None:
        if self._writes:
            await asyncio.gather(*self._writes)

    async def _pricing(self, model: str) -> dict:
        async with self._catalog_lock:
            if self._catalog_until <= monotonic():
                try:
                    response = await self.client.get(MODELS_URL, timeout=4)
                    response.raise_for_status()
                    catalog = response.json().get("data")
                    if not isinstance(catalog, list):
                        raise ValueError("Invalid OpenRouter catalog")
                    self._catalog = {row["id"]: row["pricing"] for row in catalog if isinstance(row, dict)
                                     and isinstance(row.get("id"), str) and isinstance(row.get("pricing"), dict)}
                    self._catalog_until = monotonic() + 300
                except (httpx.HTTPError, AttributeError, ValueError):
                    raise CostAccountingUnavailable from None
        pricing = self._catalog.get(model)
        if not pricing or any(amount(pricing.get(key)) is None for key in ("prompt", "completion")):
            raise CostAccountingUnavailable
        return pricing

    async def quote(self, model: str, input_bytes: int, max_tokens: int) -> tuple[Decimal, dict]:
        pricing = await self._pricing(model)
        overrides = pricing.get("overrides") or []
        prices = [pricing, *(row for row in overrides if isinstance(row, dict))] if isinstance(overrides, list) else [pricing]

        def maximum(key: str) -> Decimal:
            return max((amount(row.get(key)) or Decimal(0) for row in prices), default=Decimal(0))

        prompt = maximum("prompt")
        completion = maximum("completion")
        request = maximum("request")
        input_rate = prompt + maximum("input_cache_write")
        output_rate = max(completion, maximum("internal_reasoning"))
        # A conservative text estimate includes room for the provider's chat template.
        reserve = ((input_bytes + 256) * input_rate + max_tokens * output_rate + request).quantize(
            USD_QUANTUM, rounding=ROUND_CEILING
        )
        limits = {"prompt": format(prompt * 1_000_000, "f"), "completion": format(completion * 1_000_000, "f"),
                  "request": format(request, "f")}
        return reserve, limits

    async def start(self, call, attempt: ProviderAttempt, model: str, fallback: bool, reserved: Decimal) -> None:
        async with self.database.connection() as conn:
            await conn.execute("SELECT pg_advisory_xact_lock(%s)", (BUDGET_LOCK,))
            row = await (await conn.execute("SELECT clock_timestamp() AS at")).fetchone()
            started = row["at"]
            if call.enforced:
                start, end = month_bounds(started)
                spend = await (await conn.execute("""
                    SELECT COALESCE(sum(COALESCE(cost_usd, reserved_usd)), 0) AS total
                    FROM ease_ai_attempts WHERE started_at >= %s AND started_at < %s
                """, (start, end))).fetchone()
                if spend["total"] >= call.limit or spend["total"] + reserved > call.limit:
                    raise BudgetExceeded
            if not call.started:
                await self.database.reserve_translation(conn, call.user_id, call.tier,
                                                        call.values.user_daily_limit, call.values.global_daily_limit)
            await conn.execute("""
                INSERT INTO ease_ai_attempts (id, request_id, user_id, tier, requested_model, fallback, started_at, reserved_usd)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """, (attempt.id, call.id, call.user_id, call.tier, model, fallback, started, reserved))

    async def finish(self, attempt: ProviderAttempt) -> None:
        async def write():
            try:
                async with asyncio.timeout(3), self.database.connection() as conn:
                    await conn.execute("SELECT pg_advisory_xact_lock(%s)", (BUDGET_LOCK,))
                    await conn.execute("""
                        UPDATE ease_ai_attempts SET finished_at = clock_timestamp(), outcome = %s,
                            generation_id = %s, served_model = %s, cost_usd = %s, input_tokens = %s, output_tokens = %s,
                            reconcile_after = CASE WHEN %s::text IS NOT NULL AND %s::numeric IS NULL
                                THEN clock_timestamp() + INTERVAL '15 seconds' END
                        WHERE id = %s AND finished_at IS NULL
                    """, (attempt.outcome, attempt.generation_id, attempt.served_model, attempt.cost,
                          attempt.input_tokens, attempt.output_tokens, attempt.generation_id, attempt.cost, attempt.id))
            except (DatabaseError, PoolTimeout, TimeoutError):
                LOGGER.warning("ai_attempt_receipt_write_failed")

        task = asyncio.create_task(write())
        self._writes.add(task)
        task.add_done_callback(self._writes.discard)
        await asyncio.shield(task)

    async def reconcile(self) -> None:
        async with self.database.connection() as conn:
            await conn.execute("""
                UPDATE ease_ai_attempts SET outcome = 'interrupted', finished_at = clock_timestamp()
                WHERE finished_at IS NULL AND started_at < CURRENT_TIMESTAMP - INTERVAL '3 minutes'
            """)
            batch = await (await conn.execute("""
                WITH due AS (
                    SELECT id FROM ease_ai_attempts WHERE cost_usd IS NULL AND generation_id IS NOT NULL
                        AND reconcile_after <= CURRENT_TIMESTAMP
                    ORDER BY reconcile_after LIMIT 8 FOR UPDATE SKIP LOCKED
                )
                UPDATE ease_ai_attempts AS a SET reconcile_tries = reconcile_tries + 1,
                    reconcile_after = CASE WHEN reconcile_tries < 6
                        THEN CURRENT_TIMESTAMP + MAKE_INTERVAL(secs => 30 * (2 ^ reconcile_tries)) END
                FROM due WHERE a.id = due.id RETURNING a.id, a.generation_id
            """)).fetchall()
        for row in batch:
            try:
                response = await self.client.get(GENERATION_URL, params={"id": row["generation_id"]},
                                                 headers={"Authorization": f"Bearer {self.api_key}"}, timeout=4)
                response.raise_for_status()
                data = json.loads(response.content, parse_float=Decimal).get("data")
                if not isinstance(data, dict) or data.get("id") != row["generation_id"]:
                    continue
                cost = amount(data.get("total_cost"))
                if cost is None:
                    continue
            except (httpx.HTTPError, AttributeError, ValueError, RecursionError):
                continue
            async with self.database.connection() as conn:
                await conn.execute("SELECT pg_advisory_xact_lock(%s)", (BUDGET_LOCK,))
                await conn.execute("""
                    UPDATE ease_ai_attempts SET cost_usd = %s, reconcile_after = NULL,
                        served_model = COALESCE(%s, served_model), input_tokens = COALESCE(input_tokens, %s),
                        output_tokens = COALESCE(output_tokens, %s)
                    WHERE id = %s AND cost_usd IS NULL
                """, (cost, reported_model(data.get("model")), tokens(data.get("native_tokens_prompt")),
                      tokens(data.get("native_tokens_completion")), row["id"]))

    async def maintain(self) -> None:
        while True:
            try:
                async with asyncio.timeout(38):
                    await self.reconcile()
            except (DatabaseError, PoolTimeout, TimeoutError):
                LOGGER.warning("ai_cost_reconciliation_failed")
            await asyncio.sleep(30)


class CostRequest:
    def __init__(self, costs: APICosts, user_id: UUID, tier: str, values: AISettings):
        self.costs = costs
        self.id = uuid4()
        self.user_id = user_id
        self.tier = tier
        self.values = values
        self.started = False
        self.limit = Decimal(values.monthly_ai_budget_cents) / 100
        self.enforced = values.ai_budget_hard_limit and self.limit > 0

    @asynccontextmanager
    async def attempt(self, model: str, body: dict, *, fallback: bool = False):
        attempt = ProviderAttempt(uuid4())
        reserved = Decimal(0)
        if self.enforced:
            input_bytes = len(json.dumps(body, ensure_ascii=False).encode())
            reserved, limits = await self.costs.quote(model, input_bytes, body["max_tokens"])
            body["provider"]["max_price"] = limits
        await self.costs.start(self, attempt, model, fallback, reserved)
        self.started = True
        try:
            yield attempt
        except (asyncio.CancelledError, GeneratorExit):
            if attempt.outcome != "ok":
                attempt.outcome = "interrupted"
            raise
        finally:
            await self.costs.finish(attempt)
