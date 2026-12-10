"""Password hashing and browser session credentials for the Ease operator."""

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from getpass import getpass
from urllib.parse import urlsplit

from .settings import Settings

SESSION_SECONDS = 8 * 60 * 60
LOGIN_WINDOW_SECONDS = 15 * 60
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
PASSWORD_HASH = re.compile(r"scrypt:([0-9a-f]{32}):([0-9a-f]{64})")


def password_digest(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=48 * 1024**2, dklen=32)


def require_admin_password(password: str) -> None:
    if not 16 <= len(password) <= 256:
        raise ValueError("Use a password of 16 to 256 characters")


def hash_password(password: str) -> str:
    require_admin_password(password)
    salt = secrets.token_bytes(16)
    return f"scrypt:{salt.hex()}:{password_digest(password, salt).hex()}"


@dataclass(frozen=True)
class AdminAccess:
    origin: str
    host: str
    secure: bool
    key: bytes
    salt: bytes
    password_hash: bytes

    @property
    def cookie(self) -> str:
        return "__Secure-ease-admin" if self.secure else "ease-admin"

    def verify(self, password: str) -> bool:
        return hmac.compare_digest(password_digest(password, self.salt), self.password_hash)

    def digest(self, scope: str, value: str) -> bytes:
        return hmac.digest(self.key, (scope + "\0" + value).encode(), "sha256")

    def session_key(self, token: str | None) -> bytes | None:
        return self.digest("session", token) if token and TOKEN.fullmatch(token) else None

    @classmethod
    def from_settings(cls, settings: Settings):
        if not settings.admin_origin or not (settings.admin_password_hash or settings.admin_password):
            return None
        origin = settings.admin_origin.strip().rstrip("/")
        parsed = urlsplit(origin)
        local = parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
        if (not parsed.hostname or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment
                or (parsed.scheme != "https" and not local)):
            raise ValueError("ADMIN_ORIGIN must be an exact HTTPS origin or an HTTP loopback origin")
        secret = settings.session_secret.get_secret_value().encode()
        if settings.admin_password_hash:
            parts = PASSWORD_HASH.fullmatch(settings.admin_password_hash.get_secret_value())
            if not parts:
                raise ValueError("Generate ADMIN_PASSWORD_HASH with python -m ease_api.admin_auth")
            salt, hashed = map(bytes.fromhex, parts.groups())
        else:
            password = settings.admin_password.get_secret_value()
            require_admin_password(password)
            # Derive a stable per-origin salt so sessions survive an ordinary restart.
            salt = hmac.digest(secret, b"ease/admin/configured-password/v1\0" + origin.encode(), "sha256")[:16]
            hashed = password_digest(password, salt)
        key = hmac.digest(secret, b"ease/admin/v1\0" + salt + hashed, "sha256")
        return cls(origin, parsed.netloc.lower(), not local, key, salt, hashed)


if __name__ == "__main__":
    password = getpass("Admin password (16 characters minimum): ")
    if password != getpass("Repeat password: "):
        raise SystemExit("Passwords do not match")
    try:
        print(hash_password(password))
    except ValueError as error:
        raise SystemExit(str(error)) from None
