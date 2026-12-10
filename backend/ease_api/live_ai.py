"""Versioned AI configuration and the shared request capacity."""

import asyncio
from dataclasses import dataclass
from datetime import datetime
from time import monotonic

from .admin_store import AdminStore
from .settings import AISettings


class ConfigurationConflict(Exception):
    pass


class RequestCapacity:
    def __init__(self, limit: int):
        self.limit = limit
        self.in_use = 0
        self._changed = asyncio.Event()

    def _wake_waiters(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()

    def set_limit(self, limit: int) -> None:
        if limit != self.limit:
            self.limit = limit
            self._wake_waiters()

    async def acquire(self) -> None:
        while self.in_use >= self.limit:
            await self._changed.wait()
        self.in_use += 1

    def release(self) -> None:
        self.in_use -= 1
        self._wake_waiters()


@dataclass(frozen=True)
class Snapshot:
    revision: int
    values: AISettings
    updated_at: datetime | None


class LiveAI:
    def __init__(self, defaults: AISettings, store: AdminStore):
        self.defaults = defaults
        self.store = store
        self.snapshot = Snapshot(0, defaults, None)
        self.capacity = RequestCapacity(defaults.max_concurrent_translations)
        self._lock = asyncio.Lock()
        self._read_until = 0.0

    def _accept(self, row: dict) -> Snapshot:
        if row["revision"] >= self.snapshot.revision:
            values = AISettings.model_validate({**self.defaults.model_dump(), **row["overrides"]}, strict=True)
            self.snapshot = Snapshot(row["revision"], values, row["updated_at"])
            self.capacity.set_limit(values.max_concurrent_translations)
        self._read_until = monotonic() + 5.0
        return self.snapshot

    async def read(self, *, fresh: bool = False) -> Snapshot:
        async with self._lock:
            if fresh or monotonic() >= self._read_until:
                self._accept(await self.store.configuration())
            return self.snapshot

    async def update(self, revision: int, patch: dict) -> Snapshot:
        active = await self.read(fresh=True)
        if revision != active.revision:
            raise ConfigurationConflict()
        before = active.values.model_dump()
        values = AISettings.model_validate({**before, **patch}, strict=True).model_dump()
        changes = {key: {"before": before[key], "after": value} for key, value in values.items() if value != before[key]}
        if not changes:
            return active
        defaults = self.defaults.model_dump()
        overrides = {key: value for key, value in values.items() if value != defaults[key]}
        saved = await self.store.save_configuration(revision, overrides, changes)
        if saved is None:
            raise ConfigurationConflict()
        return self._accept(saved)
