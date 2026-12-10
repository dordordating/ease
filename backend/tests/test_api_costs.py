import asyncio
import json
import os
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from decimal import Decimal
from unittest import IsolatedAsyncioTestCase, TestCase, skipUnless
from uuid import uuid4

import httpx
from psycopg import AsyncConnection, sql
from psycopg.conninfo import make_conninfo

from ease_api.admin_store import AdminStore
from ease_api.api_costs import APICosts, BudgetExceeded, ProviderAttempt, month_bounds
from ease_api.assistant import AssistantRequest, stream_assistant
from ease_api.db import Database
from ease_api.openrouter import OpenRouterRejected, translate_with_openrouter
from ease_api.settings import AISettings


class CapturedCostRequest:
    def __init__(self):
        self.attempts = []

    @asynccontextmanager
    async def attempt(self, model, body, *, fallback=False):
        attempt = ProviderAttempt(uuid4())
        self.attempts.append((model, fallback, attempt))
        yield attempt


def stream_response(*packets):
    return httpx.Response(200, content="".join("data: " + json.dumps(packet) + "\n\n" for packet in packets) + "data: [DONE]\n\n")


class ProviderReceiptTest(IsolatedAsyncioTestCase):
    async def test_translation_keeps_receipt_when_answer_validation_fails(self):
        costs = CapturedCostRequest()
        upstream = httpx.MockTransport(lambda _: httpx.Response(200, json={
            "id": "gen-translation", "model": "router/served-model",
            "usage": {"cost": 0.00001900123, "prompt_tokens": 240, "completion_tokens": 51},
            "choices": [{"finish_reason": "length"}],
        }))
        async with httpx.AsyncClient(transport=upstream) as client:
            with self.assertRaises(OpenRouterRejected):
                await translate_with_openrouter(client, "fixture", "router/requested", "en", "fa", "local text", 500, cost_request=costs)
        attempt = costs.attempts[0][2]
        self.assertEqual((attempt.outcome, attempt.cost, attempt.served_model, attempt.input_tokens, attempt.output_tokens),
                         ("error", Decimal("0.00001900123"), "router/served-model", 240, 51))

    async def test_stream_counts_both_models_and_reads_the_receipt_after_finish(self):
        costs = CapturedCostRequest()
        responses = iter([
            httpx.Response(503, json={"id": "gen-primary", "usage": {"cost": 0.0005}, "error": {"code": 503}}),
            stream_response({"id": "gen-fallback", "model": "router/served", "choices": [{"delta": {"content": "Hi there"}}]},
                            {"choices": [], "usage": {"cost": 0}},
                            {"choices": [{"finish_reason": "stop"}]},
                            {"choices": [], "usage": {"cost": 0.00142, "prompt_tokens": 321, "completion_tokens": 122}}),
        ])
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: next(responses))) as client:
            payload = AssistantRequest(prompt="Hello", locale="en", calendar="gregory", local_date="2026-12-10", local_time="09:15")
            events = [event async for event in stream_assistant(
                client, "fixture", "router/primary", payload, 500,
                fallback_model="router/fallback", cost_request=costs,
            )]
        self.assertEqual(events[-1]["execution"]["model"], "router/served")
        self.assertEqual([(fallback, attempt.cost, attempt.outcome) for _, fallback, attempt in costs.attempts], [
            (False, Decimal("0.0005"), "error"), (True, Decimal("0.00142"), "ok"),
        ])


class AccountingValuesTest(TestCase):
    def test_missing_and_zero_usage_are_distinct(self):
        attempt = ProviderAttempt(uuid4())
        attempt.observe({"usage": {"cost": "NaN", "prompt_tokens": True, "completion_tokens": -1}})
        self.assertEqual((attempt.cost, attempt.input_tokens, attempt.output_tokens), (None, None, None))
        attempt.observe({"usage": {"cost": 0, "prompt_tokens": 0}})
        self.assertEqual((attempt.cost, attempt.input_tokens), (Decimal(0), 0))

    def test_month_bounds_reset_at_utc_year_boundary(self):
        self.assertEqual(month_bounds(datetime(2026, 12, 31, 23, 58, tzinfo=UTC)),
                         (datetime(2026, 12, 1, tzinfo=UTC), datetime(2027, 1, 1, tzinfo=UTC)))


@skipUnless(os.getenv("EASE_COST_TEST_DATABASE"), "set EASE_COST_TEST_DATABASE for PostgreSQL integration")
class CostDatabaseTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.dsn = os.environ["EASE_COST_TEST_DATABASE"]
        self.schema = "ease_cost_test_" + uuid4().hex
        async with await AsyncConnection.connect(self.dsn) as conn:
            await conn.execute(sql.SQL("CREATE SCHEMA {} ").format(sql.Identifier(self.schema)))

        async def drop_schema():
            async with await AsyncConnection.connect(self.dsn) as conn:
                await conn.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(self.schema)))

        self.addAsyncCleanup(drop_schema)
        self.database = Database(make_conninfo(self.dsn, options=f"-c search_path={self.schema}"))
        await self.database.open()
        self.addAsyncCleanup(self.database.close)
        self.user = await self.database.upsert_user("fixture-1", "user@example.test", "First account")
        self.other = await self.database.upsert_user("fixture-2", "other@example.test", "Second account")

        def vendor(request):
            if request.url.path.endswith("/models"):
                return httpx.Response(200, json={"data": [{"id": "router/model", "pricing": {"prompt": "0", "completion": "0.000004"}}]})
            return httpx.Response(200, json={"data": {
                "id": request.url.params["id"], "total_cost": "0.00004", "native_tokens_prompt": 23, "native_tokens_completion": 5,
            }})

        self.client = httpx.AsyncClient(transport=httpx.MockTransport(vendor))
        self.addAsyncCleanup(self.client.aclose)
        self.costs = APICosts(self.database, self.client, "fixture")
        self.admin = AdminStore(self.database)

    async def test_concurrent_budget_admission_does_not_double_reserve_or_use_quota(self):
        values = AISettings(monthly_ai_budget_cents=1, ai_budget_hard_limit=True)
        ready = asyncio.Event()
        proceed = asyncio.Event()

        async def first_request():
            call = self.costs.request(self.user.id, "premium", values)
            async with call.attempt("router/model", {"provider": {}, "max_tokens": 1600}) as attempt:
                ready.set()
                await proceed.wait()
                attempt.cost = Decimal("0.0061")
                attempt.outcome = "ok"

        first = asyncio.create_task(first_request())
        try:
            await asyncio.wait_for(ready.wait(), 2)
            other = self.costs.request(self.other.id, "assistant", values)
            with self.assertRaises(BudgetExceeded):
                async with other.attempt("router/model", {"provider": {}, "max_tokens": 1600}):
                    self.fail("One budget funded two requests")
            month = (await self.admin.costs("month"))["month"]
            self.assertEqual((month["reserved_usd"], month["pending"]), (Decimal("0.0064"), 1))
        finally:
            proceed.set()
            await first
        users = (await self.admin.users("", "", 1, 20, "cost"))["users"]
        self.assertEqual([(row["id"], row["requests_today"], row["month_usd"]) for row in users], [
            (self.user.id, 1, Decimal("0.0061")), (self.other.id, 0, Decimal(0)),
        ])

    async def test_fallback_is_one_quota_request_and_reconciliation_is_idempotent(self):
        call = self.costs.request(self.user.id, "assistant", AISettings())
        async with call.attempt("router/primary", {}) as attempt:
            attempt.observe({"id": "gen-primary"})
        async with call.attempt("router/fallback", {}, fallback=True) as attempt:
            attempt.observe({"id": "gen-fallback", "model": "router/served", "usage": {"cost": "0.00018"}})
            attempt.outcome = "ok"
        before = await self.admin.costs("7")
        self.assertEqual((before["month"]["usd"], before["month"]["pending"]), (Decimal("0.00018"), 1))
        async with self.database.connection() as conn:
            await conn.execute("UPDATE ease_ai_attempts SET reconcile_after = CURRENT_TIMESTAMP WHERE generation_id = 'gen-primary'")
        await self.costs.reconcile()
        await self.costs.reconcile()
        summary = await self.admin.costs("month")
        self.assertEqual((summary["today_usd"], summary["month"]["attempts"], summary["month"]["pending"]),
                         (Decimal("0.00022"), 2, 0))
        self.assertEqual(summary["models"][0]["fallback_usd"], Decimal("0.00018"))
        self.assertEqual(summary["models"][0]["model"], "router/served")
        user = (await self.admin.users("user@", "", 1, 20))["users"][0]
        self.assertEqual((user["requests_today"], user["month_requests"], user["assistant_usd"]), (1, 1, Decimal("0.00022")))
