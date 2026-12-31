from functools import lru_cache
from typing import List
from pydantic import model_validator
from pydantic_settings import BaseSettings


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
    def app_base_url_configured(self) -> bool:
        url = (self.APP_BASE_URL or "").strip().lower()
        return bool(url) and "localhost" not in url and "127.0.0.1" not in url

    def config_warnings(self) -> List[str]:
        """Generic, secret-free configuration warnings (also shown by
        /health as booleans + these strings). Production only: local dev
        legitimately runs on SQLite/localhost/console email."""
        if not self.is_production:
            return []
        warnings = []
        if not self.app_base_url_configured:
            warnings.append(
                "APP_BASE_URL is missing or points at localhost: email "
                "links (verify/reset/email-change) will not work for users")
        elif not (self.APP_BASE_URL or "").strip().lower().startswith("https://"):
            warnings.append("APP_BASE_URL is not https: email links are insecure")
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
        origins = self.cors_origins_list
        if not origins or all("localhost" in o or "127.0.0.1" in o
                              for o in origins):
            warnings.append(
                "CORS_ORIGINS has no real frontend origin: the deployed "
                "frontend will be blocked by CORS")
        if 16 <= len(self.SECRET_KEY or "") < 32:
            warnings.append("SECRET_KEY is shorter than 32 characters")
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
        # Fail closed: only an explicit development env may use the default
        # secret (a typo'd/missing APP_ENV must not silently run insecure).
        # >=16-char secrets kept for existing deploys; 32+ recommended
        # (surfaced via config_warnings above).
        if self.APP_ENV.lower() != "development" and (
            not self.SECRET_KEY or self.SECRET_KEY == "dev-secret-change-me" or len(self.SECRET_KEY) < 16
        ):
            raise ValueError(
                "SECRET_KEY must be set to a strong random value in production "
                "(refusing to start with the known default, which would let anyone forge admin tokens)"
            )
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