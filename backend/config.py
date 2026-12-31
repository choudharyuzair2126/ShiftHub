from functools import lru_cache
from typing import List, Optional
from pydantic import model_validator
from pydantic_settings import BaseSettings

DEFAULT_SECRET_KEY = "dev-secret-change-me"


def secret_key_weak_reason(secret: Optional[str]) -> Optional[str]:
    """Why a SECRET_KEY is egregiously weak, or None if acceptable.

    Only clear-cut cases are rejected (so an existing >=16-char deploy
    secret keeps working): empty/known default, all-whitespace,
    whitespace-padded (a copy/paste accident that also breaks token
    verification across restarts if the padding changes), fewer than
    16 non-whitespace characters, or a near-constant value (one or two
    distinct non-whitespace characters, e.g. 'a'*32 or 'ab'*16).
    Passphrases with internal spaces are fine. The reason never
    contains the secret itself."""
    if not secret:
        return "SECRET_KEY is not set"
    if secret == DEFAULT_SECRET_KEY:
        return "SECRET_KEY is the known development default"
    if secret != secret.strip():
        return "SECRET_KEY has leading/trailing whitespace"
    compact = "".join(secret.split())
    if not compact:
        return "SECRET_KEY is all whitespace"
    if len(compact) < 16:
        return "SECRET_KEY has fewer than 16 non-whitespace characters"
    if len(set(compact)) <= 2:
        return ("SECRET_KEY is a repeated-character value with almost "
                "no entropy")
    return None


class Settings(BaseSettings):
    APP_NAME: str = "ShiftHub"
    # Fail closed: default is production. Local dev must opt in explicitly
    # with APP_ENV=development (enables /docs and the default secret).
    APP_ENV: str = "production"
    APP_BASE_URL: str = "http://localhost:8000"
    SECRET_KEY: str = "dev-secret-change-me"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 1440
    DATABASE_URL: str = "sqlite:///./shifthub.db"

    CORS_ORIGINS: str = "http://localhost:8000,http://127.0.0.1:8000,http://localhost:5173"

    # ---- Gemini ----
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-1.5-flash"

    # ---- Groq ----
    GROQ_API_KEY: str = ""
    GROQ_MODEL: str = "llama-3.3-70b-versatile"

    # ---- Brevo (HTTP API — preferred) ----
    BREVO_API_KEY: str = ""
    BREVO_SENDER_EMAIL: str = "no-reply@shifthub.app"
    BREVO_SENDER_NAME: str = "ShiftHub"

    # ---- Brevo (SMTP — fallback for local dev only) ----
    SMTP_HOST: str = ""
    SMTP_PORT: int = 587
    SMTP_USER: str = ""
    SMTP_PASSWORD: str = ""
    SMTP_FROM_EMAIL: str = "no-reply@shifthub.app"
    SMTP_FROM_NAME: str = "ShiftHub"

    # ---- Cloudinary ----
    CLOUDINARY_CLOUD_NAME: str = ""
    CLOUDINARY_API_KEY: str = ""
    CLOUDINARY_API_SECRET: str = ""

    MAX_UPLOAD_MB: int = 5

    @property
    def is_production(self) -> bool:
        return self.APP_ENV.lower() != "development"

    @property
    def email_configured(self) -> bool:
        return bool(self.BREVO_API_KEY
                    or (self.SMTP_HOST and self.SMTP_USER and self.SMTP_PASSWORD))

    @property
    def cloudinary_configured(self) -> bool:
        return bool(self.CLOUDINARY_CLOUD_NAME and self.CLOUDINARY_API_KEY
                    and self.CLOUDINARY_API_SECRET)

    @property
    def ai_configured(self) -> bool:
        return bool((self.GEMINI_API_KEY or "").strip()
                    or (self.GROQ_API_KEY or "").strip())

    @property
    def secret_strength_ok(self) -> bool:
        """Honest boolean for /health: a set, non-default, >=16-char
        secret that is not whitespace/repeated-character weak."""
        return secret_key_weak_reason(self.SECRET_KEY) is None

    @property
    def database_type(self) -> str:
        """Scheme only (never credentials/host) for /health."""
        url = (self.DATABASE_URL or "").strip().lower()
        scheme = url.split("://", 1)[0].split(":", 1)[0].split("+", 1)[0]
        if scheme in ("postgres", "postgresql"):
            return "postgresql"
        if scheme in ("sqlite", "mysql", "mariadb"):
            return scheme
        return "unknown" if url else "unset"

    @property
    def app_base_url_configured(self) -> bool:
        url = (self.APP_BASE_URL or "").strip().lower()
        return bool(url) and "localhost" not in url and "127.0.0.1" not in url

    def config_warnings(self) -> List[str]:
        """Generic, secret-free configuration warnings (also shown by
        /health as booleans + these strings), in EVERY environment so
        /health never claims config_ok on a half-configured dev box.
        SQLite/localhost APP_BASE_URL/localhost CORS are legitimate in
        development and only warn in production; a weak secret and
        missing email/Cloudinary/AI warn everywhere (the affected
        features genuinely do not work without them)."""
        warnings = []
        weak = secret_key_weak_reason(self.SECRET_KEY)
        if weak:
            warnings.append(
                f"{weak}: tokens can be forged or break across "
                "restarts; set a strong random SECRET_KEY (32+ chars)")
        elif len(self.SECRET_KEY or "") < 32:
            warnings.append("SECRET_KEY is shorter than 32 characters")
        if self.is_production:
            if not self.app_base_url_configured:
                warnings.append(
                    "APP_BASE_URL is missing or points at localhost: email "
                    "links (verify/reset/email-change) will not work for users")
            elif not (self.APP_BASE_URL or "").strip().lower().startswith("https://"):
                warnings.append("APP_BASE_URL is not https: email links are insecure")
            origins = self.cors_origins_list
            if not origins or all("localhost" in o or "127.0.0.1" in o
                                  for o in origins):
                warnings.append(
                    "CORS_ORIGINS has no real frontend origin: the deployed "
                    "frontend will be blocked by CORS")
        if not self.email_configured:
            warnings.append(
                "No email transport configured (BREVO_API_KEY missing): "
                "verification/reset/suspension emails will NOT be sent")
        cloud_parts = [bool(self.CLOUDINARY_CLOUD_NAME),
                       bool(self.CLOUDINARY_API_KEY),
                       bool(self.CLOUDINARY_API_SECRET)]
        if not any(cloud_parts):
            warnings.append(
                "Cloudinary is not configured: resume uploads will fail "
                "and avatar/verification files fall back to ephemeral "
                "local disk (lost on redeploy)")
        elif not all(cloud_parts):
            warnings.append(
                "Cloudinary is only partially configured (cloud name / "
                "API key / API secret): uploads will fail")
        if not self.ai_configured:
            warnings.append(
                "No AI provider configured (GEMINI_API_KEY / "
                "GROQ_API_KEY missing): AI chat and CV/city checks "
                "will use fallbacks or fail")
        return warnings

    @model_validator(mode="after")
    def _require_real_secret_in_production(self):
        # Normalize: email links are built as f"{APP_BASE_URL}/#/..." so a
        # trailing slash in the env would produce "//#/..." links.
        self.APP_BASE_URL = (self.APP_BASE_URL or "").strip().rstrip("/")
        if self.is_production:
            db_url = (self.DATABASE_URL or "").strip()
            # Fail closed: a missing DATABASE_URL on Render silently falls
            # back to a local SQLite file on ephemeral disk — every
            # redeploy would wipe all accounts/jobs. Refusing to start
            # (loud, in the deploy log) is far better than silent data
            # loss. Render/Neon set DATABASE_URL; local dev must opt in
            # with APP_ENV=development.
            if not db_url or db_url.lower().startswith("sqlite"):
                raise ValueError(
                    "DATABASE_URL must be set to a persistent database "
                    "(e.g. Postgres) in production — refusing to start on "
                    "ephemeral SQLite, which would lose all data on "
                    "redeploy. Set DATABASE_URL, or APP_ENV=development "
                    "for local development."
                )
            for warning in self.config_warnings():
                print(f"🚨 CONFIG WARNING: {warning}")
        # Fail closed: only an explicit development env may use a weak
        # secret (a typo'd/missing APP_ENV must not silently run
        # insecure). >=16-char secrets kept for existing deploys; 32+
        # recommended (surfaced via config_warnings above). Egregious
        # cases are refused even at >=16 raw chars: all-whitespace,
        # whitespace-padded, <16 non-whitespace chars, or a repeated
        # 1-2 character value ('a'*32 passes a naive length check).
        weak = secret_key_weak_reason(self.SECRET_KEY)
        if weak and self.APP_ENV.lower() != "development":
            raise ValueError(
                f"{weak} — SECRET_KEY must be set to a strong random "
                "value in production (refusing to start, which would "
                "let anyone forge admin tokens)"
            )
        if weak:
            print(f"🚨 CONFIG WARNING: {weak} (allowed only because "
                  "APP_ENV=development)")
        return self

    @property
    def cors_origins_list(self) -> List[str]:
        raw = (self.CORS_ORIGINS or "").strip()
        out = []
        for o in raw.split(","):
            o = o.strip().rstrip("/")
            # Never fall back to a wildcard: empty/"*" means no cross-origin
            # access until real origins are configured.
            if o and o != "*":
                out.append(o)
        return out

    class Config:
        env_file = ".env"
        extra = "ignore"


@lru_cache
def get_settings() -> Settings:
    return Settings()