from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from ..database import get_db
from sqlalchemy import or_
from ..models import Job, User
from ..ratelimit import rate_limit
from ..schemas import ChatRequest
from ..services import ai_service          # ← was: gemini_service

router = APIRouter(prefix="/api/ai", tags=["ai"])


@router.post("/chat", dependencies=[Depends(rate_limit("ai-chat", 20))])
def chat(data: ChatRequest, db: Session = Depends(get_db)):
    # Message/history size caps live in ChatRequest schema (1000 chars / 10 msgs).
    jobs = (
        db.query(Job)
        .join(User, Job.employer_id == User.id)
        .filter(Job.is_active == True, User.is_suspended == False,  # noqa: E712
                # Moderation: never leak pending/rejected jobs (H1);
                # legacy NULL counts as approved (one published definition).
                or_(Job.moderation_status == "approved",
                    Job.moderation_status.is_(None)))
        .limit(15)
        .all()
    )
    ctx = " | ".join([f"{j.title} in {j.city} ({j.category})" for j in jobs])
    reply = ai_service.chat(data.message, [h.model_dump() for h in (data.history or [])], ctx)
    return {"reply": reply}