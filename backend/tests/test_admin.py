import asyncio
from datetime import UTC, datetime
from unittest import IsolatedAsyncioTestCase, TestCase

from fastapi import FastAPI
from fastapi.testclient import TestClient

from ease_api.admin import admin_router
from ease_api.admin_auth import AdminAccess, hash_password
from ease_api.admin_store import LoginThrottled
from ease_api.live_ai import ConfigurationConflict, LiveAI
from ease_api.settings import AISettings, Settings


class LoginStore:
    def __init__(self):
        self.tokens = {}
        self.limited = False

    async def session_expiry(self, key):
        return self.tokens.get(key)

    async def reserve_login(self, *_):
        if self.limited:
            raise LoginThrottled()

    async def create_session(self, key, expiry, previous):
        self.tokens.pop(previous, None)
        self.tokens[key] = expiry

    async def revoke_session(self, key):
        self.tokens.pop(key, None)


class AdminAuthorizationTest(TestCase):
    def test_runtime_password_and_rotation(self):
        settings = Settings(
            pgpassword="fixture", session_secret="fixture-secret-for-administrator-tests", openrouter_api_key="fixture",
            admin_origin="https://admin.example.test", admin_password="A regular administrator passphrase",
        )
        access = AdminAccess.from_settings(settings)
        self.assertTrue(access.verify("A regular administrator passphrase"))
        self.assertEqual(access.key, AdminAccess.from_settings(settings).key)
        changed = settings.model_copy(update={"admin_password": None, "admin_password_hash": None})
        self.assertIsNone(AdminAccess.from_settings(changed))
        changed = Settings.model_validate({**settings.model_dump(), "admin_password": "A different administrator passphrase"})
        self.assertNotEqual(access.key, AdminAccess.from_settings(changed).key)

    def test_https_origin_cookie_and_session_revocation(self):
        origin = "https://admin.example.test"
        password = "local-admin-fixture-password"
        settings = Settings(
            pgpassword="fixture", session_secret="fixture-secret-for-administrator-tests",
            openrouter_api_key="fixture", admin_origin=origin, admin_password_hash=hash_password(password),
        )
        app = FastAPI()
        app.state.admin_store = LoginStore()
        app.include_router(admin_router(settings))
        with TestClient(app, base_url=origin) as client:
            self.assertEqual(client.get("/admin/api/config", headers={"Authorization": "Bearer user-session"}).status_code, 401)
            self.assertEqual(client.post("/admin/api/login", json={"password": password}).status_code, 403)
            headers = {"Origin": origin}
            app.state.admin_store.limited = True
            response = client.post("/admin/api/login", json={"password": password}, headers=headers)
            self.assertEqual(response.status_code, 429)
            self.assertIn("Retry-After", response.headers)
            app.state.admin_store.limited = False
            response = client.post("/admin/api/login", json={"password": password}, headers=headers)
            self.assertEqual(response.status_code, 200)
            cookie = response.headers["Set-Cookie"]
            for attribute in ("HttpOnly", "Secure", "Path=/admin", "SameSite=strict"):
                self.assertIn(attribute, cookie)
            self.assertTrue(client.get("/admin/api/session").json()["authenticated"])
            self.assertEqual(client.post("/admin/api/logout", headers=headers).status_code, 204)
            self.assertFalse(client.get("/admin/api/session").json()["authenticated"])
            self.assertFalse(app.state.admin_store.tokens)


class ConfigurationStore:
    def __init__(self):
        self.row = {"revision": 0, "overrides": {}, "updated_at": None}
        self.history = []

    async def configuration(self):
        return self.row.copy()

    async def save_configuration(self, revision, overrides, changes):
        if self.row["revision"] != revision:
            return None
        self.row = {"revision": revision + 1, "overrides": overrides, "updated_at": datetime.now(UTC)}
        self.history.append(changes)
        return self.row.copy()


class LiveConfigurationTest(IsolatedAsyncioTestCase):
    async def test_updates_apply_and_reject_an_older_revision(self):
        store = ConfigurationStore()
        defaults = AISettings(user_daily_limit=32)
        live = LiveAI(defaults, store)
        after = await live.update(0, {"user_daily_limit": 40, "max_concurrent_translations": 4})
        self.assertEqual(after.values.user_daily_limit, 40)
        self.assertEqual(live.capacity.limit, 4)
        self.assertEqual(store.history[0]["user_daily_limit"], {"before": 32, "after": 40})
        with self.assertRaises(ConfigurationConflict):
            await live.update(0, {"user_daily_limit": 90})
        self.assertEqual((await LiveAI(defaults, store).read()).values.user_daily_limit, 40)

    async def test_capacity_reduction_preserves_in_flight_requests(self):
        live = LiveAI(AISettings(max_concurrent_translations=2), ConfigurationStore())
        slots = live.capacity
        await slots.acquire()
        await slots.acquire()
        await live.update(0, {"max_concurrent_translations": 1})
        waiting = asyncio.create_task(slots.acquire())
        try:
            self.assertEqual(slots.in_use, 2)
            slots.release()
            await asyncio.sleep(0)
            self.assertFalse(waiting.done())
            slots.release()
            await asyncio.wait_for(waiting, 1)
            self.assertEqual(slots.in_use, 1)
            slots.release()
        finally:
            if not waiting.done():
                waiting.cancel()
