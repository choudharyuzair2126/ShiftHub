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

    @model_validator(mode="after")
    def _require_real_secret_in_production(self):
        # Fail closed: only an explicit development env may use the default
        # secret (a typo'd/missing APP_ENV must not silently run insecure).
        if (self.APP_ENV.lower() != "development"
                and self.SECRET_KEY and self.SECRET_KEY != "dev-secret-change-me"
                and 16 <= len(self.SECRET_KEY) < 32):
            # >=16 kept for existing deploys; 32+ strongly recommended.
            print("⚠️  SECRET_KEY is shorter than 32 characters; "
                  "please rotate to a 32+ character random secret.")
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