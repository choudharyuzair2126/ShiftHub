"""Public Contact Us form. Messages are stored and read by admins in the
admin panel (Contact Messages tab); nothing is emailed.

Anti-abuse / correctness rules:
- Campus NAT: generous IP cap, plus a per-email cooldown.
- email_mismatch is SNAPSHOT at submission (claimed email vs the
  logged-in sender / registered accounts at that moment), never
  recomputed later — a legitimate email change afterwards must not
  retroactively flag an honest message.
- A suspended sender's message is routed as a suspension appeal and
  charged against the same 3/day appeal bucket as
  POST /api/users/me/appeal, so the appeal limit cannot be bypassed
  through this form. Anonymous messages that look like appeals for a
  suspended account are labelled as unverified appeals and throttled
  per email.
"""
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import optional_current_user
from ..models import ContactMessage, Notification, User
from ..ratelimit import check_rate_limit, cooldown_ok, rate_limit
from ..schemas import ContactCreate
from ..services.email_service import clean_header_value

router = APIRouter(prefix="/api/contact", tags=["contact"])

_APPEAL_RE = re.compile(r"appeal|unsuspend|reactivat", re.IGNORECASE)


@router.post("", dependencies=[Depends(rate_limit("contact", 60))])
def submit_contact(data: ContactCreate,
                   user: Optional[User] = Depends(optional_current_user),
                   db: Session = Depends(get_db)):
    claimed_email = str(data.email).strip().lower()
    # Campus NAT: the IP cap is generous (60/hr); a signed-in sender
    # additionally gets a per-user cap so one account cannot flood
    # the queue by rotating claimed emails from a shared IP.
    if user is not None:
        check_rate_limit(f"contact:user:{user.id}", 20)
    # Per-email cooldown (rotating IPs cannot email-bomb the queue with
    # one address; campus users each have their own address).
    if not cooldown_ok(f"contact:{claimed_email}", 60):
        raise HTTPException(
            429, "Please wait a minute before sending another message.")

    subject = data.subject
    # Impersonation snapshot, taken now.
    if user is not None:
        email_mismatch = (user.email or "").strip().lower() != claimed_email
    else:
        email_mismatch = db.query(User.id).filter(
            func.lower(User.email) == claimed_email).first() is not None

    notify_admins = None
    if user is not None and getattr(user, "is_suspended", False):
        # Suspended sender: this IS an appeal, whatever subject they
        # picked. Same bucket as /me/appeal (3/day).
        check_rate_limit(f"suspension-appeal:user:{user.id}", 3,
                         window_seconds=86400)
        subject = "Account suspension appeal"
        notify_admins = (
            "Suspension appeal",
            f"{user.full_name} ({user.email}) appealed their account "
            "suspension via the contact form. Read it in Admin Panel "
            "→ Contact Messages.")
    elif user is None and _APPEAL_RE.search(
            f"{data.subject} {data.message}"):
        # Anonymous appeal-looking message: if the claimed email belongs
        # to a suspended account, label it unverified and throttle it
        # hard per email so it cannot flood the appeal queue.
        target = (db.query(User)
                  .filter(func.lower(User.email) == claimed_email)
                  .first())
        if target is not None and getattr(target, "is_suspended", False):
            if not cooldown_ok(f"appeal-contact:{claimed_email}", 3600):
                raise HTTPException(
                    429, "An appeal for this account was already sent "
                         "recently. Please log in to appeal from your "
                         "account-status page.")
            subject = "Suspension appeal (unverified, via contact form)"

    msg = ContactMessage(
        name=clean_header_value(data.name, 120),
        email=claimed_email,
        subject=subject,
        message=data.message.strip(),
        user_id=user.id if user else None,
        is_read=False,
        email_mismatch=email_mismatch,
    )
    db.add(msg)
    if notify_admins:
        title, content = notify_admins
        for admin in db.query(User).filter(User.role == "admin").all():
            db.add(Notification(user_id=admin.id, type="admin",
                                title=title, content=content))
    db.commit()
    db.refresh(msg)
    return {"ok": True, "id": msg.id,
            "message": "Thanks! Your message has been sent. "
                       "The ShiftHub team will get back to you soon."}
