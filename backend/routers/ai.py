from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import and_, exists, or_
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user, optional_current_user
from ..models import BlockedUser, Job, User, pkt_today
from ..ratelimit import rate_limit
from ..schemas import ChatRequest
from ..services import ai_actions, ai_service
from ..shift import normalize_shift

router = APIRouter(prefix="/api/ai", tags=["ai"])


@router.post("/chat", dependencies=[Depends(rate_limit("ai-chat", 20, per_user=True))])
def chat(data: ChatRequest, db: Session = Depends(get_db),
         _viewer: Optional[User] = Depends(optional_current_user)):
    # optional_current_user: guests pass, a suspended/deactivated token
    # gets 403 (limited-access mode excludes AI chat).
    # Message/history size caps live in ChatRequest schema (1000 chars / 10 msgs).
    #
    # Action intents in the CURRENT message ("apply to that job",
    # "post a job: ...") are handled first: they return {reply} plus
    # an optional action_proposal the user must confirm
    # (POST /api/ai/actions/{id}/confirm) before anything executes.
    # Guests/wrong roles/unverified users get a plain reply and no
    # proposal. An exact 'yes'/'confirm'/'haan' confirms the latest
    # pending proposal. Everything else is normal Q&A below.
    action_response = ai_actions.handle_chat_action(
        db, _viewer, data.message,
        [h.model_dump() for h in (data.history or [])])
    if action_response is not None:
        return action_response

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
    if _viewer is not None:
        # Do not pitch jobs from an employer in a block pair with
        # the viewer (apply would be refused anyway).
        filters.append(~exists().where(or_(
            and_(BlockedUser.blocker_id == _viewer.id,
                 BlockedUser.blocked_id == Job.employer_id),
            and_(BlockedUser.blocked_id == _viewer.id,
                 BlockedUser.blocker_id == Job.employer_id))))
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


@router.post("/actions/{action_id}/confirm",
             dependencies=[Depends(rate_limit("ai-action-confirm", 10,
                                              per_user=True))])
def confirm_action(action_id: str,
                   user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Execute a pending AI action proposal exactly once.
    -> {ok, message, type, application_id/job_id, status/...}
    404 unknown/other user's id, 410 expired/already used/cancelled.
    Suspended/deactivated tokens are 403 via get_current_user."""
    return ai_actions.confirm_action(db, user, action_id)


@router.post("/actions/{action_id}/cancel",
             dependencies=[Depends(rate_limit("ai-action-cancel", 30,
                                              per_user=True))])
def cancel_action(action_id: str,
                  user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """Cancel a pending AI action proposal (consumes it).
    -> {ok, message, type}; same 404/410 semantics as confirm."""
    return ai_actions.cancel_action(db, user, action_id)
