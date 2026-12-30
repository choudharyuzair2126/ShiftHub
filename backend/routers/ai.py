from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from typing import Optional

from ..database import get_db
from ..deps import optional_current_user
from sqlalchemy import or_
from ..models import Job, User, pkt_today
from ..ratelimit import rate_limit
from ..schemas import ChatRequest
from ..services import ai_service          # ← was: gemini_service

router = APIRouter(prefix="/api/ai", tags=["ai"])


@router.post("/chat", dependencies=[Depends(rate_limit("ai-chat", 20))])
def chat(data: ChatRequest, db: Session = Depends(get_db),
         _viewer: Optional[User] = Depends(optional_current_user)):
    # optional_current_user: guests pass, a suspended token gets 403
    # (limited-access mode excludes AI chat).
    # Message/history size caps live in ChatRequest schema (1000 chars / 10 msgs).
    jobs = (
        db.query(Job)
        .join(User, Job.employer_id == User.id)
        .filter(or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
                # Moderation: never leak pending/rejected jobs (H1);
                # legacy NULL counts as approved (one published definition).
                or_(Job.moderation_status == "approved",
                    Job.moderation_status.is_(None),
                    Job.moderation_status == ""),
                # Deadline: expired jobs never enter the AI context
                # (NULL deadline = legacy, never expires).
                or_(Job.deadline.is_(None), Job.deadline >= pkt_today()))
        .limit(15)
        .all()
    )
    ctx = " | ".join([f"{j.title} in {j.city} ({j.category})" for j in jobs])
    db.close()  # M4: release session before AI network call
    reply = ai_service.chat(data.message, [h.model_dump() for h in (data.history or [])], ctx)
    return {"reply": reply}