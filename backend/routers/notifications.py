"""Notifications: paginated list (list shape kept for compatibility,
totals in X-Total-Count / X-Has-More headers), unread filter,
mark read, delete one, clear all."""
from typing import List

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user
from ..models import Notification, User
from ..ratelimit import rate_limit
from ..schemas import NotificationOut

router = APIRouter(prefix="/api/notifications", tags=["notifications"])

_UNREAD = or_(Notification.is_read == False,  # noqa: E712
              Notification.is_read.is_(None))  # NULL = unread


@router.get("", response_model=List[NotificationOut],
            dependencies=[Depends(rate_limit("notifications", 1200,
                                             per_user=True))])
def get_notifications(
        response: Response,
        limit: int = Query(20, ge=1, le=100),
        offset: int = Query(0, ge=0),
        filter: str = Query("all"),
        unread_only: bool = Query(False),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db)):
    """Newest first. ?filter=unread (or ?unread_only=true) for unread
    only; load more with limit/offset. X-Total-Count is the filtered
    total, X-Has-More says whether another page exists."""
    mode = (filter or "all").strip().lower()
    if mode not in ("all", "unread"):
        raise HTTPException(422, "filter must be 'all' or 'unread'")
    q = db.query(Notification).filter(Notification.user_id == user.id)
    if mode == "unread" or unread_only:
        q = q.filter(_UNREAD)
    total = q.with_entities(func.count(Notification.id)).scalar() or 0
    rows = (q.order_by(Notification.created_at.desc(),
                       Notification.id.desc())
            .offset(offset).limit(limit).all())
    response.headers["X-Total-Count"] = str(total)
    response.headers["X-Has-More"] = str(offset + len(rows) < total).lower()
    return rows


@router.get("/unread-count",
            dependencies=[Depends(rate_limit("notifications", 1200,
                                             per_user=True))])
def unread_count(user: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    count = (db.query(func.count(Notification.id))
             .filter(Notification.user_id == user.id, _UNREAD)
             .scalar())
    return {"unread_count": count or 0}


@router.patch("/{notif_id}/read",
              dependencies=[Depends(rate_limit("notifications-write", 240,
                                               per_user=True))])
def mark_single_read(notif_id: int,
                     user: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    notif = (db.query(Notification)
             .filter(Notification.id == notif_id,
                     Notification.user_id == user.id).first())
    if not notif:
        raise HTTPException(404, "Notification not found")
    # Conditional bulk update: a concurrent delete wins cleanly
    # (404) instead of an ORM stale-data 500.
    claimed = (db.query(Notification)
               .filter(Notification.id == notif_id,
                       Notification.user_id == user.id)
               .update({"is_read": True}, synchronize_session=False))
    if not claimed:
        db.rollback()
        raise HTTPException(404, "Notification not found")
    db.commit()
    return {"ok": True}


@router.post("/read",
             dependencies=[Depends(rate_limit("notifications-write", 60,
                                              per_user=True))])
def mark_all_read(user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    db.query(Notification).filter(
        Notification.user_id == user.id, _UNREAD
    ).update({"is_read": True}, synchronize_session=False)
    db.commit()
    return {"ok": True}


def _clear_all(user: User, db: Session):
    deleted = (db.query(Notification)
               .filter(Notification.user_id == user.id)
               .delete(synchronize_session=False))
    db.commit()
    return {"ok": True, "deleted": deleted}


@router.delete("",
               dependencies=[Depends(rate_limit("notifications-write", 30,
                                                per_user=True))])
def clear_all_notifications(user: User = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """Delete ALL of your notifications."""
    return _clear_all(user, db)


@router.post("/clear-all",
             dependencies=[Depends(rate_limit("notifications-write", 30,
                                              per_user=True))])
def clear_all_notifications_alias(user: User = Depends(get_current_user),
                                  db: Session = Depends(get_db)):
    return _clear_all(user, db)


@router.delete("/{notif_id}",
               dependencies=[Depends(rate_limit("notifications-write", 240,
                                                per_user=True))])
def delete_notification(notif_id: int,
                        user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    notif = (db.query(Notification)
             .filter(Notification.id == notif_id,
                     Notification.user_id == user.id).first())
    if not notif:
        raise HTTPException(404, "Notification not found")
    deleted = (db.query(Notification)
               .filter(Notification.id == notif_id,
                       Notification.user_id == user.id)
               .delete(synchronize_session=False))
    if not deleted:
        db.rollback()
        raise HTTPException(404, "Notification not found")
    db.commit()
    return {"ok": True}
