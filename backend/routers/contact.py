"""Public Contact Us form. Messages are stored and read by admins in the
admin panel (Contact Messages tab); nothing is emailed."""
from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import optional_current_user
from ..models import ContactMessage, User
from ..ratelimit import rate_limit
from ..schemas import ContactCreate

router = APIRouter(prefix="/api/contact", tags=["contact"])


@router.post("", dependencies=[Depends(rate_limit("contact", 5))])
def submit_contact(data: ContactCreate,
                   user: Optional[User] = Depends(optional_current_user),
                   db: Session = Depends(get_db)):
    msg = ContactMessage(
        name=data.name.strip(),
        email=str(data.email).strip().lower(),
        subject=data.subject,
        message=data.message.strip(),
        user_id=user.id if user else None,
        is_read=False,
    )
    db.add(msg)
    db.commit()
    db.refresh(msg)
    return {"ok": True, "id": msg.id,
            "message": "Thanks! Your message has been sent. "
                       "The ShiftHub team will get back to you soon."}
