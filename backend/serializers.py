"""Response helpers that must not leak stored private paths."""
from .models import User
from .schemas import UserOut


def user_out(user: User) -> UserOut:
    out = UserOut.model_validate(user)
    # Never send the stored resume path/URL to the browser. The file is
    # served only through the authenticated resume endpoints.
    out.has_resume = bool(user.resume_path)
    return out
