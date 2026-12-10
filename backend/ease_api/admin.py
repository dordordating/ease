"""Same-origin Ease administration panel and authenticated data endpoints."""

import asyncio
import logging
import math
import secrets
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError

from .admin_auth import AdminAccess, LOGIN_WINDOW_SECONDS, SESSION_SECONDS
from .admin_store import LoginThrottled
from .email_auth import verification_sender_configured
from .live_ai import ConfigurationConflict, Snapshot
from .settings import AISettings, Settings

ASSETS = Path(__file__).with_name("admin_assets")
ADMIN_HEADERS = {
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
    "font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow",
}


class AdminInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class SignIn(AdminInput):
    password: SecretStr = Field(min_length=1, max_length=256)


class UsersQuery(AdminInput):
    query: str = Field(default="", max_length=100)
    locale: str = Field(default="", max_length=30)
    page: int = Field(default=1, ge=1, le=50_000)
    sort: Literal["active", "cost"] = "active"


class ConfigurationWrite(AdminInput):
    revision: int = Field(ge=0, le=9_007_199_254_740_991)
    changes: dict[str, int | str | bool] = Field(min_length=1, max_length=len(AISettings.model_fields))


def configuration_payload(active: Snapshot, defaults: AISettings) -> dict:
    return {"revision": active.revision, "values": active.values.model_dump(),
            "defaults": defaults.model_dump(), "updated_at": active.updated_at}


def admin_router(settings: Settings) -> APIRouter:
    try:
        access = AdminAccess.from_settings(settings)
    except ValueError:
        logging.getLogger("uvicorn.error").warning("admin_console_configuration_invalid")
        return APIRouter()
    if access is None:
        return APIRouter()
    password_checks = asyncio.BoundedSemaphore(1)

    async def enforce_origin(request: Request) -> None:
        if request.headers.get("host", "").lower() != access.host:
            raise HTTPException(404, "not_found")
        if request.method == "POST" and request.headers.get("origin") != access.origin:
            raise HTTPException(403, "admin_origin_required")

    def session_key(request: Request) -> bytes | None:
        return access.session_key(request.cookies.get(access.cookie))

    async def expires_at(request: Request) -> datetime | None:
        key = session_key(request)
        return await request.app.state.admin_store.session_expiry(key) if key else None

    async def require_admin(request: Request) -> None:
        if await expires_at(request) is None:
            raise HTTPException(401, "admin_sign_in_required")

    router = APIRouter(prefix="/admin", dependencies=[Depends(enforce_origin)], include_in_schema=False)
    authenticated = APIRouter(prefix="/api", dependencies=[Depends(require_admin)])

    @router.get("")
    @router.get("/")
    async def console():
        return FileResponse(ASSETS / "index.html", media_type="text/html")

    @router.get("/assets/{name}")
    async def asset(name: Literal["panel.css", "panel.js", "Vazir-Variable.woff2", "ease.png"]):
        return FileResponse(ASSETS / name)

    @router.get("/api/session")
    async def session(request: Request):
        expiry = await expires_at(request)
        return {"authenticated": expiry is not None, "expires_at": expiry}

    @router.post("/api/login")
    async def login(payload: SignIn, request: Request, response: Response):
        store = request.app.state.admin_store
        now = datetime.now(UTC)
        stamp = int(now.timestamp())
        window = stamp - stamp % LOGIN_WINDOW_SECONDS
        window_start = datetime.fromtimestamp(window, UTC)
        source = request.client.host if request.client else "unknown"
        try:
            async with asyncio.timeout(0.3):
                await password_checks.acquire()
        except TimeoutError:
            raise HTTPException(503, "admin_busy", headers={"Retry-After": "2"}) from None
        try:
            try:
                await store.reserve_login(window_start, access.digest("login", "global"), access.digest("source", source))
            except LoginThrottled:
                retry = math.ceil(window + LOGIN_WINDOW_SECONDS - now.timestamp())
                raise HTTPException(429, "admin_login_limited", headers={"Retry-After": str(retry)}) from None
            if not await asyncio.to_thread(access.verify, payload.password.get_secret_value()):
                raise HTTPException(401, "admin_invalid_password")
        finally:
            password_checks.release()

        token = secrets.token_urlsafe(32)
        expiry = datetime.now(UTC) + timedelta(seconds=SESSION_SECONDS)
        await store.create_session(access.session_key(token), expiry, session_key(request))
        response.set_cookie(access.cookie, token, max_age=SESSION_SECONDS, path="/admin", secure=access.secure,
                            httponly=True, samesite="strict")
        return {"authenticated": True, "expires_at": expiry}

    @router.post("/api/logout")
    async def logout(request: Request):
        key = session_key(request)
        if key:
            await request.app.state.admin_store.revoke_session(key)
        response = Response(status_code=204)
        response.delete_cookie(access.cookie, path="/admin", secure=access.secure, httponly=True, samesite="strict")
        return response

    @authenticated.get("/overview")
    async def overview(request: Request, days: Literal["7", "30"] = "7"):
        state = request.app.state
        active = await state.live_ai.read()
        result = await state.admin_store.overview(int(days))
        mail_enabled = bool(settings.mail_oauth_origin and settings.mail_extension_ids)
        result["integrations"] = {
            "account_google": bool(settings.oauth_client_ids),
            "account_email": verification_sender_configured(settings),
            "gmail": mail_enabled and bool(settings.mail_google_client_id and settings.mail_google_client_secret),
            "outlook": mail_enabled and bool(settings.mail_microsoft_client_id and settings.mail_microsoft_client_secret),
        }
        result["capacity"] = {
            "user_daily_limit": active.values.user_daily_limit,
            "global_daily_limit": active.values.global_daily_limit,
            "max_concurrent_translations": active.values.max_concurrent_translations,
            "active_requests": state.live_ai.capacity.in_use,
        }
        result["started_at"] = state.started_at
        return result

    @authenticated.post("/users")
    async def users(payload: UsersQuery, request: Request):
        state = request.app.state
        result = await state.admin_store.users(payload.query.strip(), payload.locale, payload.page, 20, payload.sort)
        result["daily_limit"] = (await state.live_ai.read()).values.user_daily_limit
        return result

    @authenticated.get("/costs")
    async def costs(request: Request, period: Literal["month", "7", "30"] = "month"):
        state = request.app.state
        active = await state.live_ai.read()
        result = await state.admin_store.costs(period)
        result["budget_cents"] = active.values.monthly_ai_budget_cents
        result["hard_limit"] = active.values.ai_budget_hard_limit
        return result

    @authenticated.get("/config")
    async def configuration(request: Request):
        state = request.app.state
        result = configuration_payload(await state.live_ai.read(fresh=True), state.live_ai.defaults)
        result["history"] = await state.admin_store.configuration_history()
        return result

    @authenticated.post("/config")
    async def save_configuration(payload: ConfigurationWrite, request: Request):
        state = request.app.state
        try:
            active = await state.live_ai.update(payload.revision, payload.changes)
        except ConfigurationConflict:
            raise HTTPException(409, "admin_configuration_changed") from None
        except ValidationError as error:
            fields = [item["loc"][0] for item in error.errors(include_input=False)
                      if item["loc"] and item["loc"][0] in AISettings.model_fields]
            raise HTTPException(422, {"code": "admin_invalid_configuration", "fields": fields}) from None
        result = configuration_payload(active, state.live_ai.defaults)
        result["history"] = await state.admin_store.configuration_history()
        return result

    router.include_router(authenticated)
    return router
