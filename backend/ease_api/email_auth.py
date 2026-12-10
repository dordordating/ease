"""Passwordless Ease accounts backed by verified email and revocable device sessions."""

import asyncio
import re
import secrets
import smtplib
import ssl
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from hashlib import sha256
from hmac import digest
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

from .auth import issue_session
from .db import EmailAccountSession
from .mail_smtp import address
from .settings import Settings

_EMAIL_TEXT = {
    "en": ("Your Ease verification code", "Enter this code in Ease within 10 minutes.", "If you didn’t request a code, you can ignore this email."),
    "fa": ("کد تأیید Ease", "این کد را تا ۱۰ دقیقه در Ease وارد کنید.", "اگر کدی درخواست نکردید، این ایمیل را نادیده بگیرید."),
    "es": ("Tu código de verificación de Ease", "Introduce este código en Ease en los próximos 10 minutos.", "Si no solicitaste un código, puedes ignorar este correo."),
    "fr": ("Votre code de vérification Ease", "Saisissez ce code dans Ease dans les 10 minutes.", "Si vous n’avez pas demandé de code, ignorez cet e-mail."),
    "pt-BR": ("Seu código de verificação do Ease", "Digite este código no Ease em até 10 minutos.", "Se você não solicitou um código, ignore este e-mail."),
    "ar": ("رمز التحقق من Ease", "أدخل هذا الرمز في Ease خلال ١٠ دقائق.", "إذا لم تطلب رمزًا، يمكنك تجاهل هذه الرسالة."),
    "de": ("Dein Ease-Bestätigungscode", "Gib diesen Code innerhalb von 10 Minuten in Ease ein.", "Falls du keinen Code angefordert hast, kannst du diese E-Mail ignorieren."),
    "ja": ("Ease の確認コード", "10 分以内にこのコードを Ease に入力してください。", "コードをリクエストしていない場合は、このメールを無視してください。"),
}


class ClientDetails(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    locale: str = Field(pattern=r"^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$", max_length=30)
    extension_version: str = Field(pattern=r"^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$", max_length=23)


class EmailStart(ClientDetails):
    email: str = Field(max_length=254)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        value = address(value.strip().lower())
        local, domain = value.split("@")
        if local.startswith(".") or local.endswith(".") or ".." in local or any(
            len(label) > 63 or label.startswith("-") or label.endswith("-") for label in domain.split(".")
        ):
            raise ValueError("Invalid email address")
        return value


class EmailVerify(ClientDetails):
    challenge_id: UUID
    code: SecretStr = Field(min_length=6, max_length=6)

    @field_validator("code")
    @classmethod
    def code_digits(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[0-9]{6}", value.get_secret_value()):
            raise ValueError("Invalid verification code")
        return value


class EmailRefresh(ClientDetails):
    refresh_token: SecretStr = Field(min_length=43, max_length=43)

    @field_validator("refresh_token")
    @classmethod
    def token_chars(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", value.get_secret_value()):
            raise ValueError("Invalid refresh token")
        return value


def send_verification_email(settings: Settings, to: str, code: str, locale: str) -> None:
    title, instructions, footer = _EMAIL_TEXT.get(locale, _EMAIL_TEXT["en"])
    message = EmailMessage()
    message["From"] = Address("Ease", addr_spec=address(settings.auth_smtp_from))
    message["To"] = to
    message["Subject"] = title
    message["Date"] = formatdate()
    message["Message-ID"] = make_msgid(domain=settings.auth_smtp_from.rsplit("@", 1)[1])
    message.set_content(f"{instructions}\n\n{code}\n\n{footer}")
    direction = "rtl" if locale in ("fa", "ar") else "ltr"
    message.add_alternative(
        f'<div dir="{direction}" style="font:16px sans-serif;color:#222">'
        f'<p><strong>Ease</strong></p><p>{instructions}</p>'
        f'<p dir="ltr" style="font:700 29px monospace;letter-spacing:5px;text-align:center;padding:14px;background:#f1eef9;border-radius:8px">{code}</p>'
        f'<p>{footer}</p></div>', subtype="html",
    )
    context = ssl.create_default_context()
    options = {"host": settings.auth_smtp_host, "port": settings.auth_smtp_port, "timeout": 8}
    smtp = smtplib.SMTP_SSL(**options, context=context) if settings.auth_smtp_security == "ssl" else smtplib.SMTP(**options)
    with smtp:
        if settings.auth_smtp_security == "starttls":
            smtp.starttls(context=context)
        if settings.auth_smtp_user:
            smtp.login(settings.auth_smtp_user, settings.auth_smtp_password.get_secret_value())
        smtp.send_message(message)


def verification_sender_configured(settings: Settings) -> bool:
    if not settings.auth_smtp_host or bool(settings.auth_smtp_user) != bool(settings.auth_smtp_password):
        return False
    try:
        address(settings.auth_smtp_from)
    except ValueError:
        return False
    return True


def email_auth_router(settings: Settings) -> APIRouter:
    router = APIRouter(prefix="/v1/auth/email")
    secret = settings.session_secret.get_secret_value().encode()
    sender_available = verification_sender_configured(settings)
    delivery = asyncio.Semaphore(4)

    def code_digest(challenge: UUID, code: str) -> bytes:
        return digest(secret, b"ease/email/code/v1\0" + challenge.bytes + code.encode("ascii"), "sha256")

    def token_digest(token: str) -> bytes:
        return sha256(token.encode("ascii")).digest()

    def response(account: EmailAccountSession) -> dict:
        return {
            "access_token": issue_session(account.user_id, secret, settings.session_ttl_minutes, session_id=account.id),
            "token_type": "bearer", "expires_in": settings.session_ttl_minutes * 60, "session_id": str(account.id),
            "user": {"id": str(account.user_id), "workspace_id": account.workspace_id, "email": account.email, "name": account.name},
        }

    @router.post("/start")
    async def start(payload: EmailStart, request: Request):
        if not sender_available:
            raise HTTPException(503, "email_delivery_unavailable")
        challenge = uuid4()
        code = f"{secrets.randbelow(1_000_000):06d}"
        source = request.client.host if request.client else "unknown"
        source_key = digest(secret, b"ease/email/source/v1\0" + source.encode(), "sha256")
        database = request.app.state.database
        wait = await database.create_email_challenge(challenge, payload.email, source_key, code_digest(challenge, code))
        if wait:
            raise HTTPException(429, "email_rate_limited", headers={"Retry-After": str(wait)})
        try:
            await asyncio.wait_for(delivery.acquire(), timeout=1.0)
        except TimeoutError:
            raise HTTPException(503, "email_delivery_unavailable") from None
        try:
            await asyncio.to_thread(send_verification_email, settings, payload.email, code, payload.locale)
        except (OSError, smtplib.SMTPException, ValueError):
            raise HTTPException(503, "email_delivery_unavailable") from None
        finally:
            delivery.release()
        return {"challenge_id": str(challenge), "expires_in": 600, "retry_after": 60}

    @router.post("/verify")
    async def verify(payload: EmailVerify, request: Request):
        refresh = secrets.token_urlsafe(32)
        error, account = await request.app.state.database.verify_email_challenge(
            payload.challenge_id, code_digest(payload.challenge_id, payload.code.get_secret_value()),
            token_digest(refresh), payload.locale, payload.extension_version,
        )
        if error:
            raise HTTPException(409 if error == "email_account_conflict" else 400, error)
        return {**response(account), "refresh_token": refresh}

    @router.post("/refresh")
    async def refresh(payload: EmailRefresh, request: Request):
        account = await request.app.state.database.refresh_email_session(
            token_digest(payload.refresh_token.get_secret_value()), payload.locale, payload.extension_version,
        )
        if not account:
            raise HTTPException(401, "session_invalid")
        return response(account)

    @router.post("/logout", status_code=204)
    async def logout(payload: EmailRefresh, request: Request):
        await request.app.state.database.revoke_email_session(token_digest(payload.refresh_token.get_secret_value()))
        return Response(status_code=204)

    return router
