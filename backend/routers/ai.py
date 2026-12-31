from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import or_
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import optional_current_user
from ..models import Job, User, pkt_today
from ..ratelimit import rate_limit
from ..schemas import ChatRequest
from ..services import ai_service
from ..shift import normalize_shift

router = APIRouter(prefix="/api/ai", tags=["ai"])


@router.post("/chat", dependencies=[Depends(rate_limit("ai-chat", 20))])
def chat(data: ChatRequest, db: Session = Depends(get_db),
         _viewer: Optional[User] = Depends(optional_current_user)):
    # optional_current_user: guests pass, a suspended token gets 403
    # (limited-access mode excludes AI chat).
    # Message/history size caps live in ChatRequest schema (1000 chars / 10 msgs).
    # Context = the NEWEST 15 live jobs with the fields a student asks
    # about (id for linking, pay, shift, deadline), never pending/
    # rejected/closed/expired or suspended/deactivated-employer jobs.
    filters = [
        or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
        or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
        or_(Job.moderation_status == "approved",
            Job.moderation_status.is_(None),
            Job.moderation_status == ""),
        or_(Job.deadline.is_(None), Job.deadline >= pkt_today()),
    ]
    if hasattr(User, "is_deactivated"):
        filters.append(or_(User.is_deactivated == False,  # noqa: E712
                           User.is_deactivated.is_(None)))
    jobs = (
        db.query(Job)
        .join(User, Job.employer_id == User.id)
        .filter(*filters)
        .order_by(Job.created_at.desc(), Job.id.desc())
        .limit(15)
        .all()
    )
    lines = []
    for j in jobs:
        deadline = j.deadline.isoformat() if j.deadline else "no deadline"
        lines.append(
            f"#{j.id} {j.title} | {j.city} | {j.category or 'General'} | "
            f"{j.job_type or 'Part-time'} | pay: {j.pay or 'not listed'} | "
            f"shift: {normalize_shift(j.shift) or 'not listed'} | "
            f"apply by: {deadline}")
    ctx = "\n".join(lines)
    db.close()  # release session before AI network call
    reply = ai_service.chat(data.message,
                            [h.model_dump() for h in (data.history or [])], ctx)
    return {"reply": reply}
