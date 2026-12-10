"""Count operations by service and outcome without storing request contents."""

import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from time import perf_counter

from psycopg import Error
from psycopg_pool import PoolTimeout
from starlette.types import ASGIApp, Receive, Scope, Send

from .admin_store import AdminStore

SERVICES = ("translation", "assistant", "accounts", "sync", "markets", "mail")
OUTCOMES = ("ok", "error", "limited", "rejected", "busy", "aborted")


def service_for(path: str) -> str | None:
    if path == "/v1/translate":
        return "translation"
    if path == "/v1/assistant":
        return "assistant"
    if path in ("/v1/workspace-sync", "/v2/workspace-sync"):
        return "sync"
    prefix = path.split("/", 3)[:3]
    if len(prefix) == 3 and prefix[1] == "v1":
        return {"auth": "accounts", "markets": "markets", "mail": "mail"}.get(prefix[2])
    return None


@dataclass
class Sample:
    requests: int
    total_ms: int
    last_at: datetime


class ServiceActivity:
    def __init__(self):
        self._samples: dict[tuple[datetime, str, str], Sample] = {}

    def record(self, service: str, outcome: str, milliseconds: int) -> None:
        at = datetime.now(UTC)
        hour = at.replace(minute=0, second=0, microsecond=0)
        self._add((hour, service, outcome), Sample(1, max(milliseconds, 0), at))

    def _add(self, key: tuple[datetime, str, str], sample: Sample) -> None:
        current = self._samples.get(key)
        if current:
            current.requests += sample.requests
            current.total_ms += sample.total_ms
            current.last_at = max(current.last_at, sample.last_at)
        else:
            self._samples[key] = sample

    async def flush(self, store: AdminStore) -> None:
        if not self._samples:
            return
        pending, self._samples = self._samples, {}
        start = datetime.now(UTC) - timedelta(days=2)
        rows = [(*key, sample.requests, sample.total_ms, sample.last_at) for key, sample in pending.items() if key[0] >= start]
        try:
            if rows:
                async with asyncio.timeout(4):
                    await store.record_activity(rows)
        except (Error, PoolTimeout, TimeoutError, asyncio.CancelledError) as error:
            for key, sample in pending.items():
                if key[0] >= start:
                    self._add(key, sample)
            if isinstance(error, asyncio.CancelledError):
                raise
            logging.getLogger("uvicorn.error").warning("service_activity_flush_failed")


async def flush_activity_periodically(activity: ServiceActivity, store: AdminStore, stop: asyncio.Event) -> None:
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=30)
        except TimeoutError:
            await activity.flush(store)


class ActivityMiddleware:
    def __init__(self, app: ASGIApp, activity: ServiceActivity):
        self.app = app
        self.activity = activity

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        service = service_for(scope["path"]) if scope["type"] == "http" and scope["method"] != "OPTIONS" else None
        if service is None:
            await self.app(scope, receive, send)
            return
        started = perf_counter()
        status = 0
        complete = False
        state = scope.setdefault("state", {})

        async def sample(message):
            nonlocal status, complete
            await send(message)
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body" and not message.get("more_body", False):
                complete = True

        try:
            await self.app(scope, receive, sample)
        except Exception:
            state["operation_outcome"] = "error"
            raise
        finally:
            outcome = state.get("operation_outcome")
            if outcome not in OUTCOMES:
                if not complete:
                    outcome = "aborted"
                elif status >= 500:
                    outcome = "error"
                elif status == 429:
                    outcome = "limited"
                else:
                    outcome = "rejected" if status >= 400 else "ok"
            elapsed = round((perf_counter() - started) * 1000)
            self.activity.record(service, outcome, elapsed)
