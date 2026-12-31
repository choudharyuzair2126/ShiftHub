"""Application chat.

GET /api/messages/application/{app_id} returns an OBJECT (changed
from a bare list for H3 pagination):
    {"messages": [...ascending...], "has_more": bool,
     "oldest_id": int|null, "next_before_id": int|null}
Default page is the LATEST 100 messages. Load older with
?before_id=<next_before_id> while has_more. ?limit=1..200.
(?offset=N is accepted as "skip N newest" for older clients.)

GET /api/messages/conversations -> {"conversations": [...],
"total": int, "has_more": bool} inbox, newest activity first.

DELETE /api/messages/application/{app_id}/{message_id} (alias
DELETE /api/messages/{message_id}) soft-deletes your own message:
content becomes "Message deleted", is_deleted=true in payloads.
"""
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user
from ..models import (Application, BlockedUser, Job, Message,
                      Notification, User, block_state)
from ..ratelimit import rate_limit
from ..schemas import MessageCreate, MessageOut, MessagesPage

router = APIRouter(prefix="/api/messages", tags=["messages"])

DELETED_BODY = "Message deleted"


def _job_approved(job) -> bool:
    return (job.moderation_status or "approved") == "approved"


def _hidden(user) -> bool:
    """Suspended or deactivated."""
    return bool(user is not None and (getattr(user, "is_suspended", False)
                                      or getattr(user, "is_deactivated", False)))


def _blocked_between(db: Session, a_id: int, b_id: int) -> bool:
    """Block enforcement: either direction blocks messaging."""
    from ..models import blocked_pair_exists
    return blocked_pair_exists(db, a_id, b_id)


def _block_fields(db: Session, viewer_id, other_id) -> dict:
    by_me, by_them = block_state(db, viewer_id, other_id)
    return {"is_blocked": bool(by_me or by_them),
            "blocked_by_me": bool(by_me),
            "blocked_by_them": bool(by_them)}


def _display_name(user, viewer_id) -> str:
    """Deactivated counterparty identity is redacted everywhere
    (history stays readable); your own name is never redacted."""
    if user is None:
        return "Unknown"
    if getattr(user, "is_deactivated", False) and user.id != viewer_id:
        return "Deactivated user"
    return user.full_name or "Unknown"


def _verify_access(app_id: int, user: User, db: Session,
                   lock: bool = False) -> tuple[Application, Job]:
    """Participant-only lookup (404 for everyone else). With lock,
    takes the job row then the application row (the global lock
    order: job -> application -> user) and populate_existing() so a
    parallel withdraw/reject that committed while we waited is seen,
    not a stale identity-map copy."""
    app = db.get(Application, app_id)
    if not app:
        raise HTTPException(404, "Application not found")
    if lock:
        job = (db.query(Job).filter(Job.id == app.job_id)
               .with_for_update().populate_existing().first())
        app = (db.query(Application).filter(Application.id == app_id)
               .with_for_update().populate_existing().first())
    else:
        job = db.get(Job, app.job_id)
    if not job or not app:
        db.rollback()
        raise HTTPException(404, "Job not found")
    if user.id != app.student_id and user.id != job.employer_id:
        db.rollback()
        raise HTTPException(404, "Application not found")  # no existence oracle
    return app, job


def _counterpart(app, job, user, db, lock=False):
    other_id = job.employer_id if user.id == app.student_id else app.student_id
    if lock:
        return (db.query(User).filter(User.id == other_id)
                .with_for_update().populate_existing().first())
    return db.get(User, other_id)


def _out(m: Message, sender_name: str) -> MessageOut:
    out = MessageOut.model_validate(m)
    out.sender_name = sender_name
    out.is_deleted = (m.content or "") == DELETED_BODY or bool(
        getattr(m, "is_deleted", False))
    if out.is_deleted:
        out.content = DELETED_BODY
    return out


@router.get("/conversations",
            dependencies=[Depends(rate_limit("conversations", 120,
                                             per_user=True))])
def conversations(limit: int = Query(50, ge=1, le=100),
                  offset: int = Query(0, ge=0),
                  user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """Inbox: one row per application that has at least one message,
    newest activity first, paginated IN SQL (limit/offset in the
    query). History is readable by BOTH parties even for pending/
    rejected jobs and suspended/deactivated counterparties
    (read-only: sending stays blocked in those states); a
    deactivated counterparty's identity is redacted. Deleted
    messages never count as unread. Block fields are relative to
    the viewer: blocked_by_me / blocked_by_them / is_blocked."""
    last_id = (db.query(Message.application_id,
                        func.max(Message.id).label("mid"))
               .group_by(Message.application_id).subquery())
    # The counterparty row joins in SQL: student for the employer,
    # employer for the student.
    if user.role == "employer":
        participant = Job.employer_id == user.id
        other_join = User.id == Application.student_id
    else:
        participant = Application.student_id == user.id
        other_join = User.id == Job.employer_id
    q = (db.query(Application, Job, Message, User)
         .join(Job, Application.job_id == Job.id)
         .join(last_id, last_id.c.application_id == Application.id)
         .join(Message, Message.id == last_id.c.mid)
         .outerjoin(User, other_join)
         .filter(participant))
    total = (q.with_entities(func.count(Application.id)).scalar() or 0)
    page = (q.order_by(Message.id.desc())
            .offset(offset).limit(limit).all())
    unread = {}
    if page:
        for app_id, count in (db.query(Message.application_id,
                                       func.count(Message.id))
                              .filter(Message.application_id.in_(
                                          [a.id for a, *_ in page]),
                                      Message.sender_id != user.id,
                                      or_(Message.is_read == False,  # noqa: E712
                                          Message.is_read.is_(None)),
                                      or_(Message.is_deleted == False,  # noqa: E712
                                          Message.is_deleted.is_(None)),
                                      Message.content != DELETED_BODY)
                              .group_by(Message.application_id).all()):
            unread[app_id] = count
    # Block direction for the whole page in one query.
    block_pairs = {}
    other_ids = [o.id for _a, _j, _m, o in page if o is not None]
    if other_ids:
        for blocker, blocked_id in db.query(
                BlockedUser.blocker_id, BlockedUser.blocked_id).filter(
                or_(and_(BlockedUser.blocker_id == user.id,
                         BlockedUser.blocked_id.in_(other_ids)),
                    and_(BlockedUser.blocked_id == user.id,
                         BlockedUser.blocker_id.in_(other_ids)))).all():
            other = blocked_id if blocker == user.id else blocker
            me, them = block_pairs.get(other, (False, False))
            block_pairs[other] = (me or blocker == user.id,
                                  them or blocker != user.id)
    out = []
    for app, job, last, other in page:
        deactivated = bool(other is not None
                           and getattr(other, "is_deactivated", False)
                           and other.id != user.id)
        by_me, by_them = block_pairs.get(
            other.id if other else None, (False, False))
        out.append({
            "application_id": app.id,
            "job_id": job.id,
            "job_title": job.title,
            "application_status": app.status,
            "other_user_id": other.id if other else None,
            "other_name": _display_name(other, user.id),
            "other_role": other.role if other else None,
            "other_has_avatar": bool(other and other.has_avatar
                                     and not deactivated),
            "other_deactivated": deactivated,
            "company_name": (other.company_name if other
                             and other.role == "employer"
                             and not deactivated else None),
            "last_message": {
                "id": last.id,
                "content": (DELETED_BODY
                            if (last.content or "") == DELETED_BODY
                            or getattr(last, "is_deleted", False)
                            else (last.content or "")[:200]),
                "sender_id": last.sender_id,
                "is_read": bool(last.is_read),
                "is_deleted": bool((last.content or "") == DELETED_BODY
                                   or getattr(last, "is_deleted", False)),
                "created_at": last.created_at,
            },
            "unread_count": unread.get(app.id, 0),
            "is_blocked": bool(by_me or by_them),
            "blocked_by_me": bool(by_me),
            "blocked_by_them": bool(by_them),
            "last_message_at": last.created_at,
            "interview_at": getattr(app, "interview_at", None),
        })
    return {"conversations": out, "total": total,
            "has_more": offset + len(out) < total}


@router.get("/blocked-users",
            dependencies=[Depends(rate_limit("blocked-list", 120,
                                             per_user=True))])
def blocked_users(user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """Users the CURRENT user has blocked (only their own blocks;
    people who blocked them are not listed).
    -> {blocked: [{user_id, full_name, role, blocked_at}]}"""
    rows = (db.query(BlockedUser, User)
            .outerjoin(User, User.id == BlockedUser.blocked_id)
            .filter(BlockedUser.blocker_id == user.id)
            .order_by(BlockedUser.created_at.desc(),
                      BlockedUser.id.desc())
            .limit(500).all())
    return {"blocked": [
        {"user_id": row.blocked_id,
         "full_name": _display_name(target, user.id),
         "role": target.role if target else None,
         "blocked_at": row.created_at}
        for row, target in rows]}


@router.delete("/blocked-users/{user_id}",
               dependencies=[Depends(rate_limit("unblock", 60,
                                                per_user=True))])
def unblock_user(user_id: int,
                 user: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Unblock: removes only the current user's block. If the other
    party also blocked them, the response says so honestly:
    {ok, blocked_by_me: false, blocked_by_them: true,
     is_blocked: true} — still blocked, not by you."""
    db.query(BlockedUser).filter(
        BlockedUser.blocker_id == user.id,
        BlockedUser.blocked_id == user_id).delete(
            synchronize_session=False)
    db.commit()
    return {"ok": True, "blocked_user_id": user_id,
            **_block_fields(db, user.id, user_id)}


@router.get("/application/{app_id}", response_model=MessagesPage,
            dependencies=[Depends(rate_limit("messages-read", 240,
                                             per_user=True))])
def get_messages(app_id: int, limit: int = Query(100, ge=1, le=200),
                 before_id: Optional[int] = Query(None, ge=1),
                 offset: int = Query(0, ge=0),
                 user: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    app, job = _verify_access(app_id, user, db)
    q = db.query(Message).filter(Message.application_id == app_id)
    if before_id is not None:
        q = q.filter(Message.id < before_id)
    rows = (q.order_by(Message.id.desc())
            .offset(offset if before_id is None else 0)
            .limit(limit + 1).all())
    has_more = len(rows) > limit
    rows = list(reversed(rows[:limit]))  # ascending for display
    names = {}
    sender_ids = {m.sender_id for m in rows}
    if sender_ids:
        names = {u.id: _display_name(u, user.id) for u in
                 db.query(User).filter(User.id.in_(sender_ids)).all()}
    messages = [_out(m, names.get(m.sender_id, "Unknown")) for m in rows]
    oldest = rows[0].id if rows else None
    other = _counterpart(app, job, user, db)
    return {"messages": messages, "has_more": has_more,
            "oldest_id": oldest,
            "next_before_id": oldest if has_more else None,
            **_block_fields(db, user.id, other.id if other else None),
            "other_user_id": other.id if other else None,
            "other_name": _display_name(other, user.id),
            "other_deactivated": bool(
                other is not None
                and getattr(other, "is_deactivated", False)
                and other.id != user.id)}


@router.post("/application/{app_id}", response_model=MessageOut,
             dependencies=[Depends(rate_limit("messages", 120, per_user=True))])
def send_message(app_id: int, data: MessageCreate,
                 user: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    # Job+application+counterpart rows locked: a parallel withdraw /
    # reject / suspend either commits first (and is seen here) or
    # waits for this send — no message lands on a closed application.
    app, job = _verify_access(app_id, user, db, lock=True)
    if app.status == "withdrawn":
        db.rollback()
        raise HTTPException(
            400, "This application was withdrawn, so messaging for it is closed")
    if app.status == "rejected":
        db.rollback()
        raise HTTPException(
            400, "This application was rejected, so messaging for it is "
                 "closed. You can still read the history, and report a "
                 "problem through the Contact page.")
    if not _job_approved(job):
        db.rollback()
        raise HTTPException(
            400, "This job is not approved by admin, so messaging for it is closed")
    other = _counterpart(app, job, user, db, lock=True)
    if other is None:
        db.rollback()
        raise HTTPException(404, "Application not found")
    if _hidden(other):
        db.rollback()
        raise HTTPException(403, "This account is unavailable, so "
                                 "messaging is closed")
    if _blocked_between(db, user.id, other.id if other else -1):
        db.rollback()
        raise HTTPException(403, "Messaging is blocked between you "
                                 "and this user because one of you "
                                 "has blocked the other")
    m = Message(application_id=app_id, sender_id=user.id,
                content=data.content.strip())
    db.add(m)
    db.add(Notification(
        user_id=other.id, application_id=app_id, type="message",
        title="New Message",
        content=f"{user.full_name} sent you a message about '{job.title}'."))
    db.commit()
    db.refresh(m)
    return _out(m, user.full_name)


@router.post("/application/{app_id}/read",
             dependencies=[Depends(rate_limit("messages-read", 240,
                                              per_user=True))])
def mark_read(app_id: int, user: User = Depends(get_current_user),
              db: Session = Depends(get_db)):
    app, job = _verify_access(app_id, user, db)
    db.query(Message).filter(
        Message.application_id == app_id,
        Message.sender_id != user.id,
        (Message.is_read == False) | (Message.is_read.is_(None))  # noqa: E712
    ).update({"is_read": True}, synchronize_session=False)
    db.commit()
    return {"ok": True}


def _delete_own(db: Session, message_id: int, user: User,
                app_id: Optional[int] = None):
    m = db.get(Message, message_id)
    if (not m or m.sender_id != user.id
            or (app_id is not None and m.application_id != app_id)):
        raise HTTPException(404, "Message not found")
    if (m.content or "") != DELETED_BODY or not getattr(
            m, "is_deleted", False):
        m.content = DELETED_BODY
        m.is_deleted = True
        db.commit()
    return {"ok": True, "message_id": m.id, "is_deleted": True,
            "content": DELETED_BODY}


@router.delete("/application/{app_id}/{message_id}",
               dependencies=[Depends(rate_limit("messages", 120,
                                                per_user=True))])
def delete_message(app_id: int, message_id: int,
                   user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Soft-delete your own message (idempotent). The other party's
    messages and nonexistent ids are 404."""
    _verify_access(app_id, user, db)
    return _delete_own(db, message_id, user, app_id=app_id)


@router.delete("/{message_id}",
               dependencies=[Depends(rate_limit("messages", 120,
                                                per_user=True))])
def delete_message_by_id(message_id: int,
                         user: User = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    return _delete_own(db, message_id, user)
