"""Response helpers that must not leak stored private paths."""
from .models import User
from .schemas import UserOut
from .services.cloudinary_service import resume_signed_url


def user_out(user: User) -> UserOut:
    out = UserOut.model_validate(user)
    out.resume_path = resume_signed_url(user.resume_path or "")
    return out
