import os

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import inspect, text

from .config import get_settings
from .database import Base, engine
from .routers import (
    admin, ai, applications, auth, contact, jobs, messages, notifications, users, verification,
)

settings = get_settings()
Base.metadata.create_all(bind=engine)


MIGRATION_WARNINGS = []


def _run(sql: str, warn: str = "", critical: bool = False) -> bool:
    """Run one migration statement in its own transaction.

    Critical DDL (adding a column the ORM requires) fails startup
    loudly — running without it would 500 every request anyway, and a
    silent skip hides the real problem. Non-critical failures (e.g. a
    unique index blocked by legacy duplicate rows) print a loud
    warning, are recorded in MIGRATION_WARNINGS (surfaced by /health),
    and never block the remaining statements — important on Postgres,
    where one failed statement aborts the whole transaction."""
    try:
        with engine.begin() as conn:
            conn.execute(text(sql))
        return True
    except Exception as e:
        message = f"{type(e).__name__}: {e}"
        print(f"🚨 Migration statement failed ({sql[:90]}…): {message[:300]}")
        if warn:
            print(f"🚨 WARNING: {warn}")
            MIGRATION_WARNINGS.append(warn)
        else:
            MIGRATION_WARNINGS.append(
                f"Migration statement failed: {sql[:90]}")
        if critical:
            raise RuntimeError(
                f"Critical schema migration failed: {sql[:120]} — "
                f"{message[:300]}") from e
        return False


def _exists(sql: str) -> bool:
    """Cheap existence probe so write statements (and their locks) only
    run when there is actually something to repair — no per-startup
    write churn on a healthy database."""
    try:
        with engine.connect() as conn:
            return conn.execute(text(sql)).first() is not None
    except Exception:
        return False


def _rows(sql: str):
    try:
        with engine.connect() as conn:
            return [tuple(r) for r in conn.execute(text(sql)).fetchall()]
    except Exception:
        return []


def _run_if(sql: str, guard_sql: str, warn: str = "") -> bool:
    if _exists(guard_sql):
        return _run(sql, warn=warn)
    return True


def _count(sql: str) -> int:
    """Aggregate count for migration logging (bounded: one row back)."""
    rows = _rows(sql)
    try:
        return int(rows[0][0]) if rows else 0
    except (TypeError, ValueError, IndexError):
        return 0


def _delete_applications_where(condition: str, label: str, has) -> None:
    """Delete applications matching `condition` FK-safely: their
    messages and timeline events go with them, notifications are
    detached (application_id NULL) so the user's inbox history
    survives. Used for NULL-FK and orphan applications, which can
    never be shown or acted on. Logged + surfaced in /health for
    this startup only (a later clean startup reports nothing)."""
    count = _count(f"SELECT COUNT(*) FROM applications WHERE {condition}")
    if not count:
        return
    print(f"🧹 Migration: deleting {count} {label} application(s) "
          "with their messages/events (notifications detached)")
    MIGRATION_WARNINGS.append(
        f"Deleted {count} {label} application(s) at startup "
        "(messages/events removed, notifications detached)")
    subquery = f"(SELECT id FROM applications WHERE {condition})"
    if has("messages"):
        _run(f"DELETE FROM messages WHERE application_id IN {subquery}")
    if has("application_events"):
        _run("DELETE FROM application_events "
             f"WHERE application_id IN {subquery}")
    if has("notifications"):
        _run("UPDATE notifications SET application_id = NULL "
             f"WHERE application_id IN {subquery}")
    _run(f"DELETE FROM applications WHERE {condition}")


# Every column the ORM expects, per table, for repairing partial/legacy
# tables. create_all() makes whole missing tables; this covers tables
# that exist but predate newer columns.
_TABLE_COLUMNS = {
    "users": {
        "email": "VARCHAR(255) DEFAULT ''",
        "password_hash": "VARCHAR(255) DEFAULT ''",
        "full_name": "VARCHAR(120) DEFAULT ''",
        "role": "VARCHAR(20) DEFAULT 'student'",
        "city": "VARCHAR(80) DEFAULT ''",
        "phone": "VARCHAR(30) DEFAULT ''",
        "bio": "TEXT DEFAULT ''",
        "skills": "JSON DEFAULT '[]'",
        "education": "VARCHAR(255) DEFAULT ''",
        "experience": "VARCHAR(255) DEFAULT ''",
        "resume_path": "VARCHAR(500) DEFAULT ''",
        "company_name": "VARCHAR(120) DEFAULT ''",
        "avatar_path": "VARCHAR(500)",
        "email_prefs": "JSON",
        "is_verified": "BOOLEAN DEFAULT FALSE",
        "verify_token": "VARCHAR(64) DEFAULT ''",
        "reset_token": "VARCHAR(64) DEFAULT ''",
        "reset_expires": "TIMESTAMP",
        "verify_expires": "TIMESTAMP",
        "pending_email": "VARCHAR(255) DEFAULT ''",
        "email_change_token": "VARCHAR(64) DEFAULT ''",
        "email_change_expires": "TIMESTAMP",
        "token_version": "INTEGER DEFAULT 0",
        "failed_login_attempts": "INTEGER DEFAULT 0",
        "lockout_until": "TIMESTAMP",
        "verification_status": "VARCHAR(20) DEFAULT 'unverified'",
        "is_suspended": "BOOLEAN DEFAULT FALSE",
        "suspension_reason": "TEXT DEFAULT ''",
        "suspended_at": "TIMESTAMP",
        "is_deactivated": "BOOLEAN DEFAULT FALSE",
        # Primary admin (env-seeded account only; see _seed_admin_from_env).
        "is_primary_admin": "BOOLEAN DEFAULT FALSE",
        "created_at": "TIMESTAMP",
    },
    "jobs": {
        "employer_id": "INTEGER",
        "title": "VARCHAR(150) DEFAULT ''",
        "description": "TEXT DEFAULT ''",
        "category": "VARCHAR(60) DEFAULT 'General'",
        "city": "VARCHAR(80) DEFAULT ''",
        "address": "VARCHAR(200) DEFAULT ''",
        "pay": "VARCHAR(60) DEFAULT ''",
        "job_type": "VARCHAR(40) DEFAULT 'Part-time'",
        "required_skills": "JSON DEFAULT '[]'",
        "shift": "VARCHAR(60) DEFAULT ''",
        "is_active": "BOOLEAN DEFAULT TRUE",
        "moderation_status": "VARCHAR(20) DEFAULT 'approved'",
        "rejection_reason": "TEXT DEFAULT ''",
        "moderation_version": "INTEGER DEFAULT 0",
        "deadline": "DATE",
        "views_count": "INTEGER DEFAULT 0",
        "client_request_id": "VARCHAR(64)",
        "created_at": "TIMESTAMP",
    },
    "applications": {
        "job_id": "INTEGER", "student_id": "INTEGER",
        "cover_note": "TEXT DEFAULT ''",
        "status": "VARCHAR(30) DEFAULT 'pending'",
        "match_score": "FLOAT DEFAULT 0",
        "interview_at": "TIMESTAMP",
        "interview_note": "VARCHAR(500)",
        "interview_location": "VARCHAR(500) DEFAULT ''",
        "interview_response": "VARCHAR(30)",
        "cv_analysis": "TEXT DEFAULT ''",
        "created_at": "TIMESTAMP",
    },
    "application_events": {
        "application_id": "INTEGER",
        "event": "VARCHAR(60) DEFAULT ''",
        "actor_id": "INTEGER",
        "note": "TEXT",
        "created_at": "TIMESTAMP",
    },
    "messages": {
        "application_id": "INTEGER", "sender_id": "INTEGER",
        "content": "TEXT DEFAULT ''",
        "is_read": "BOOLEAN DEFAULT FALSE",
        "is_deleted": "BOOLEAN DEFAULT FALSE",
        "created_at": "TIMESTAMP",
    },
    "notifications": {
        "user_id": "INTEGER", "application_id": "INTEGER",
        "type": "VARCHAR(50) DEFAULT 'info'",
        "title": "VARCHAR(150) DEFAULT ''",
        "content": "TEXT DEFAULT ''",
        "is_read": "BOOLEAN DEFAULT FALSE",
        "created_at": "TIMESTAMP",
    },
    "verification_requests": {
        "user_id": "INTEGER",
        "role": "VARCHAR(20) DEFAULT 'student'",
        "organization": "VARCHAR(200) DEFAULT ''",
        "business_type": "VARCHAR(60) DEFAULT ''",
        "address": "VARCHAR(300) DEFAULT ''",
        "registration_number": "VARCHAR(120) DEFAULT ''",
        "document_type": "VARCHAR(60) DEFAULT ''",
        "note": "TEXT DEFAULT ''",
        "status": "VARCHAR(20) DEFAULT 'pending'",
        "rejection_reason": "TEXT DEFAULT ''",
        "reviewed_by": "INTEGER",
        "reviewed_at": "TIMESTAMP",
        "created_at": "TIMESTAMP",
    },
    "verification_files": {
        "request_id": "INTEGER",
        "kind": "VARCHAR(30) DEFAULT 'document'",
        "provider": "VARCHAR(20) DEFAULT 'local'",
        "storage_key": "VARCHAR(500) DEFAULT ''",
        "resource_type": "VARCHAR(20) DEFAULT 'image'",
        "original_name": "VARCHAR(255) DEFAULT ''",
        "content_type": "VARCHAR(100) DEFAULT ''",
        "size_bytes": "INTEGER DEFAULT 0",
        "original_size_bytes": "INTEGER DEFAULT 0",
        "created_at": "TIMESTAMP",
    },
    "city_checks": {
        "name_lower": "VARCHAR(80) DEFAULT ''",
        "is_real": "BOOLEAN DEFAULT FALSE",
        "canonical": "VARCHAR(80) DEFAULT ''",
        "created_at": "TIMESTAMP",
    },
    "saved_jobs": {
        "user_id": "INTEGER", "job_id": "INTEGER",
        "created_at": "TIMESTAMP",
    },
    "admin_audit_logs": {
        "admin_id": "INTEGER",
        "action": "VARCHAR(60) DEFAULT ''",
        "target_type": "VARCHAR(40) DEFAULT ''",
        "target_id": "INTEGER",
        "details": "TEXT DEFAULT ''",
        "created_at": "TIMESTAMP",
    },
    "contact_messages": {
        "name": "VARCHAR(120) DEFAULT ''",
        "email": "VARCHAR(255) DEFAULT ''",
        "subject": "VARCHAR(60) DEFAULT ''",
        "message": "TEXT DEFAULT ''",
        "user_id": "INTEGER",
        "is_read": "BOOLEAN DEFAULT FALSE",
        # NULL = legacy row predating the submission-time snapshot.
        "email_mismatch": "BOOLEAN",
        "reply_text": "TEXT DEFAULT ''",
        "replied_at": "TIMESTAMP",
        "replied_by": "INTEGER",
        "created_at": "TIMESTAMP",
    },
    "blocked_users": {
        "blocker_id": "INTEGER", "blocked_id": "INTEGER",
        "created_at": "TIMESTAMP",
    },
    # Job-view dedupe (one counted view per viewer per job per day).
    "job_views": {
        "job_id": "INTEGER",
        "viewer_key": "VARCHAR(80) DEFAULT ''",
        "view_date": "DATE",
        "created_at": "TIMESTAMP",
    },
    # AI-assistant action proposals awaiting confirmation.
    "pending_ai_actions": {
        "user_id": "INTEGER",
        "type": "VARCHAR(20) DEFAULT ''",
        "payload": "JSON DEFAULT '{}'",
        "summary": "TEXT DEFAULT ''",
        "details": "JSON DEFAULT '{}'",
        "status": "VARCHAR(20) DEFAULT 'pending'",
        "expires_at": "TIMESTAMP",
        "created_at": "TIMESTAMP",
    },
}

# NULLs that would break Out schemas / logic, repaired in ONE guarded
# UPDATE per table (only when a NULL actually exists).
_TABLE_COALESCE = {
    "users": {
        "email": "''", "full_name": "''", "role": "'student'",
        "city": "''", "phone": "''", "bio": "''", "skills": "'[]'",
        "education": "''", "experience": "''", "resume_path": "''",
        "company_name": "''", "is_verified": "FALSE",
        "verification_status": "'unverified'", "is_suspended": "FALSE",
        "suspension_reason": "''", "is_deactivated": "FALSE",
        "is_primary_admin": "FALSE",
        "failed_login_attempts": "0", "token_version": "0",
        "pending_email": "''", "email_change_token": "''",
    },
    "jobs": {
        "title": "''", "description": "''", "category": "'General'",
        "city": "''", "address": "''", "pay": "''",
        "job_type": "'Part-time'", "shift": "''",
        "required_skills": "'[]'", "is_active": "TRUE",
        "moderation_status": "'approved'", "rejection_reason": "''",
        "moderation_version": "0",
        "views_count": "0",
    },
    "applications": {
        "cover_note": "''", "status": "'pending'", "match_score": "0",
        "interview_location": "''",
    },
    "messages": {"content": "''", "is_read": "FALSE",
                 "is_deleted": "FALSE"},
    "notifications": {
        "type": "'info'", "title": "''", "content": "''",
        "is_read": "FALSE",
    },
    "verification_requests": {
        "role": "'student'", "organization": "''",
        "business_type": "''", "address": "''",
        "registration_number": "''", "document_type": "''",
        "note": "''", "status": "'pending'", "rejection_reason": "''",
    },
    "verification_files": {
        "kind": "'document'", "provider": "'local'",
        "storage_key": "''", "resource_type": "'image'",
        "original_name": "''", "content_type": "''",
        "size_bytes": "0", "original_size_bytes": "0",
    },
    "city_checks": {"name_lower": "''", "is_real": "FALSE",
                    "canonical": "''"},
    "admin_audit_logs": {"action": "''", "target_type": "''",
                         "details": "''"},
    "contact_messages": {
        "name": "''", "email": "''", "subject": "''", "message": "''",
        "is_read": "FALSE", "reply_text": "''",
    },
    # payload/details JSON NULLs are tolerated by the confirm path
    # (payload or {}); a NULL expires_at coalesces to now = expired,
    # never to a live proposal.
    "pending_ai_actions": {
        "type": "''", "summary": "''", "status": "'pending'",
        "expires_at": "CURRENT_TIMESTAMP",
    },
}


def _ensure_schema_columns():
    """Repair/upgrade existing tables (lightweight migration).

    Order matters:
    1. add missing columns (critical DDL — loud failure),
    2. clean duplicates/orphans (so unique indexes can be created and
       the timeline backfill does not resurrect deleted duplicates),
    3. coalesce legacy NULLs (guarded, one UPDATE per table),
    4. backfill application_events per application,
    5. create indexes (unique-index failure is loud + in /health).
    Every write is guarded by an existence probe: a healthy database
    does no writes at startup."""
    try:
        inspector = inspect(engine)
    except Exception as e:
        print(f"🚨 Schema migration check failed: {e}")
        MIGRATION_WARNINGS.append("Schema migration check failed")
        return

    def columns(table, insp=None):
        insp = insp or inspector
        if not insp.has_table(table):
            return None
        return {c["name"] for c in insp.get_columns(table)}

    def has(table):
        return inspector.has_table(table)

    # 1) Missing columns on partial/legacy tables.
    for table, additions in _TABLE_COLUMNS.items():
        cols = columns(table)
        if cols is None:
            # create_all should have made it; if it is still missing the
            # app cannot work — say so loudly (health shows it too).
            print(f"🚨 Table {table} is missing after create_all")
            MIGRATION_WARNINGS.append(f"Table {table} is missing")
            continue
        for col, ddl in additions.items():
            if col not in cols:
                _run(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}",
                     critical=True)
    inspector = inspect(engine)  # refresh after DDL

    # Audit history must survive account deletion: the cascade sets
    # admin_id to NULL. Postgres needs the NOT NULL dropped (SQLite has
    # no ALTER COLUMN; there the cascade falls back to deleting just
    # the deleted user's own audit rows).
    if engine.dialect.name == "postgresql" and has("admin_audit_logs"):
        _run("ALTER TABLE admin_audit_logs "
             "ALTER COLUMN admin_id DROP NOT NULL")

    orphan_file_metas = []

    # 2a) Verification crash-orphans: 'uploading' rows left at startup
    # belong to an interrupted submit. Cancel them AND delete their
    # stored files (DB-known metas; a file stored in the instant
    # before a crash with no DB row yet cannot be found this way).
    if has("verification_requests") and has("verification_files"):
        orphan_file_metas += _rows(
            "SELECT vf.provider, vf.storage_key, vf.resource_type "
            "FROM verification_files vf "
            "JOIN verification_requests vr ON vf.request_id = vr.id "
            "WHERE vr.status = 'uploading' LIMIT 1000")
        _run_if(
            "DELETE FROM verification_files WHERE request_id IN "
            "(SELECT id FROM verification_requests "
            "WHERE status = 'uploading')",
            "SELECT 1 FROM verification_requests "
            "WHERE status = 'uploading' LIMIT 1")
        _run_if(
            "UPDATE verification_requests SET status = 'cancelled' "
            "WHERE status = 'uploading'",
            "SELECT 1 FROM verification_requests "
            "WHERE status = 'uploading' LIMIT 1")
        # Cancel legacy duplicate pending requests (keep the earliest).
        _run_if(
            "UPDATE verification_requests SET status = 'cancelled' "
            "WHERE status = 'pending' AND id NOT IN "
            "(SELECT MIN(id) FROM verification_requests "
            "WHERE status = 'pending' GROUP BY user_id)",
            "SELECT 1 FROM verification_requests "
            "WHERE status = 'pending' GROUP BY user_id "
            "HAVING COUNT(*) > 1 LIMIT 1")
        # Orphan files/requests (parent row gone). NOT EXISTS, not
        # NOT IN: a NULL request_id/user_id makes NOT IN evaluate to
        # NULL and the orphan row would survive every startup.
        orphan_file_metas += _rows(
            "SELECT provider, storage_key, resource_type "
            "FROM verification_files vf WHERE NOT EXISTS "
            "(SELECT 1 FROM verification_requests vr "
            "WHERE vr.id = vf.request_id) LIMIT 1000")
        _run_if(
            "DELETE FROM verification_files WHERE NOT EXISTS "
            "(SELECT 1 FROM verification_requests vr "
            "WHERE vr.id = verification_files.request_id)",
            "SELECT 1 FROM verification_files vf WHERE NOT EXISTS "
            "(SELECT 1 FROM verification_requests vr "
            "WHERE vr.id = vf.request_id) LIMIT 1")
        if has("users"):
            orphan_user_request = (
                "user_id IS NULL OR NOT EXISTS "
                "(SELECT 1 FROM users u "
                "WHERE u.id = verification_requests.user_id)")
            orphan_file_metas += _rows(
                "SELECT vf.provider, vf.storage_key, vf.resource_type "
                "FROM verification_files vf "
                "JOIN verification_requests vr ON vf.request_id = vr.id "
                "WHERE vr.user_id IS NULL OR NOT EXISTS "
                "(SELECT 1 FROM users u WHERE u.id = vr.user_id) "
                "LIMIT 1000")
            _run_if(
                "DELETE FROM verification_files WHERE request_id IN "
                "(SELECT id FROM verification_requests "
                f"WHERE {orphan_user_request})",
                "SELECT 1 FROM verification_requests "
                f"WHERE {orphan_user_request} LIMIT 1")
            _run_if(
                "DELETE FROM verification_requests "
                f"WHERE {orphan_user_request}",
                "SELECT 1 FROM verification_requests "
                f"WHERE {orphan_user_request} LIMIT 1")
            # Users stuck at 'pending' with no live request (cancelled
            # above / legacy) go back to unverified so they can resubmit.
            _run_if(
                "UPDATE users SET verification_status = 'unverified' "
                "WHERE verification_status = 'pending' AND NOT EXISTS "
                "(SELECT 1 FROM verification_requests vr "
                "WHERE vr.user_id = users.id "
                "AND vr.status IN ('pending', 'uploading'))",
                "SELECT 1 FROM users "
                "WHERE verification_status = 'pending' AND NOT EXISTS "
                "(SELECT 1 FROM verification_requests vr "
                "WHERE vr.user_id = users.id "
                "AND vr.status IN ('pending', 'uploading')) LIMIT 1")

    # 2b) Invalid applications first: NULL job/student (legacy rows;
    # grouping them used to crash startup on int(None)) and orphans
    # whose job/student is gone. Neither can ever be displayed or
    # acted on, and both block the unique index / timeline backfill.
    if has("applications"):
        _delete_applications_where(
            "job_id IS NULL OR student_id IS NULL",
            "NULL job/student", has)
        orphan_parts = []
        if has("jobs"):
            orphan_parts.append(
                "NOT EXISTS (SELECT 1 FROM jobs j "
                "WHERE j.id = applications.job_id)")
        if has("users"):
            orphan_parts.append(
                "NOT EXISTS (SELECT 1 FROM users u "
                "WHERE u.id = applications.student_id)")
        if orphan_parts:
            _delete_applications_where(
                " OR ".join(orphan_parts), "orphan (job/student gone)",
                has)

    # 2b2) Duplicate applications BEFORE the timeline backfill: keep
    # the earliest, move its messages/notifications/events onto the
    # keeper (conversations survive), then delete the duplicates.
    # Bounded per startup (1000 groups x 1000 rows); a larger legacy
    # backlog keeps shrinking on each restart and the unique-index
    # warning stays visible in /health until it is done.
    if has("applications"):
        dup_groups = _rows(
            "SELECT job_id, student_id, MIN(id) FROM applications "
            "WHERE job_id IS NOT NULL AND student_id IS NOT NULL "
            "GROUP BY job_id, student_id HAVING COUNT(*) > 1 "
            "LIMIT 1000")
        for job_id, student_id, keeper_id in dup_groups:
            if job_id is None or student_id is None or keeper_id is None:
                continue  # defensive: cleaned above, never crash startup
            dup_ids = [r[0] for r in _rows(
                "SELECT id FROM applications WHERE job_id = %s "
                "AND student_id = %s AND id <> %s LIMIT 1000"
                % (int(job_id), int(student_id), int(keeper_id)))]
            if not dup_ids:
                continue
            id_list = ",".join(str(int(i)) for i in dup_ids)
            for table in ("messages", "notifications",
                          "application_events"):
                if has(table):
                    _run(f"UPDATE {table} SET application_id = "
                         f"{int(keeper_id)} "
                         f"WHERE application_id IN ({id_list})")
            _run(f"DELETE FROM applications WHERE id IN ({id_list})")

    # 2c) Orphan timeline events + detached actors. NOT EXISTS so a
    # NULL application_id is cleaned too (NOT IN would skip it).
    if has("application_events") and has("applications"):
        _run_if(
            "DELETE FROM application_events WHERE NOT EXISTS "
            "(SELECT 1 FROM applications a "
            "WHERE a.id = application_events.application_id)",
            "SELECT 1 FROM application_events e WHERE NOT EXISTS "
            "(SELECT 1 FROM applications a "
            "WHERE a.id = e.application_id) LIMIT 1")
        if has("users"):
            _run_if(
                "UPDATE application_events SET actor_id = NULL "
                "WHERE actor_id IS NOT NULL AND NOT EXISTS "
                "(SELECT 1 FROM users u "
                "WHERE u.id = application_events.actor_id)",
                "SELECT 1 FROM application_events e "
                "WHERE e.actor_id IS NOT NULL AND NOT EXISTS "
                "(SELECT 1 FROM users u WHERE u.id = e.actor_id) "
                "LIMIT 1")

    # 2d) Saved jobs: NULL/orphan rows out, duplicates deduped (keep
    # earliest) so the unique index can be created.
    if has("saved_jobs"):
        saved_bad = "user_id IS NULL OR job_id IS NULL"
        if has("users"):
            saved_bad += (" OR NOT EXISTS (SELECT 1 FROM users u "
                          "WHERE u.id = saved_jobs.user_id)")
        if has("jobs"):
            saved_bad += (" OR NOT EXISTS (SELECT 1 FROM jobs j "
                          "WHERE j.id = saved_jobs.job_id)")
        _run_if(f"DELETE FROM saved_jobs WHERE {saved_bad}",
                f"SELECT 1 FROM saved_jobs WHERE {saved_bad} LIMIT 1")
        _run_if(
            "DELETE FROM saved_jobs WHERE id NOT IN "
            "(SELECT MIN(id) FROM saved_jobs GROUP BY user_id, job_id)",
            "SELECT 1 FROM saved_jobs GROUP BY user_id, job_id "
            "HAVING COUNT(*) > 1 LIMIT 1")

    # 2e) Blocked users: NULL blocker/blocked + orphans + duplicates.
    # (NULL rows survived the old NOT IN check forever and are
    # meaningless: nobody is blocked by/from a missing user.)
    if has("blocked_users"):
        blocked_bad = "blocker_id IS NULL OR blocked_id IS NULL"
        if has("users"):
            blocked_bad += (
                " OR NOT EXISTS (SELECT 1 FROM users u "
                "WHERE u.id = blocked_users.blocker_id)"
                " OR NOT EXISTS (SELECT 1 FROM users u "
                "WHERE u.id = blocked_users.blocked_id)")
        bad_blocks = _count(
            f"SELECT COUNT(*) FROM blocked_users WHERE {blocked_bad}")
        if bad_blocks:
            print(f"🧹 Migration: deleting {bad_blocks} blocked-user "
                  "row(s) with NULL/missing blocker or blocked user")
            MIGRATION_WARNINGS.append(
                f"Deleted {bad_blocks} blocked-user row(s) with "
                "NULL/missing blocker or blocked user at startup")
            _run(f"DELETE FROM blocked_users WHERE {blocked_bad}")
        _run_if(
            "DELETE FROM blocked_users WHERE id NOT IN "
            "(SELECT MIN(id) FROM blocked_users "
            "GROUP BY blocker_id, blocked_id)",
            "SELECT 1 FROM blocked_users "
            "GROUP BY blocker_id, blocked_id "
            "HAVING COUNT(*) > 1 LIMIT 1")

    # 2e2) City-check cache: NULL/'' keys are useless and would
    # collide after the NULL coalesce below; duplicates keep the
    # earliest so its unique index can be created.
    if has("city_checks"):
        _run_if(
            "DELETE FROM city_checks "
            "WHERE name_lower IS NULL OR name_lower = ''",
            "SELECT 1 FROM city_checks "
            "WHERE name_lower IS NULL OR name_lower = '' LIMIT 1")
        _run_if(
            "DELETE FROM city_checks WHERE id NOT IN "
            "(SELECT MIN(id) FROM city_checks GROUP BY name_lower)",
            "SELECT 1 FROM city_checks GROUP BY name_lower "
            "HAVING COUNT(*) > 1 LIMIT 1")

    # 2e3) Job views: NULL/orphan rows out, duplicates deduped (keep
    # earliest) so the dedupe unique index can be created.
    if has("job_views"):
        views_bad = ("job_id IS NULL OR viewer_key IS NULL "
                     "OR viewer_key = '' OR view_date IS NULL")
        if has("jobs"):
            views_bad += (" OR NOT EXISTS (SELECT 1 FROM jobs j "
                          "WHERE j.id = job_views.job_id)")
        _run_if(f"DELETE FROM job_views WHERE {views_bad}",
                f"SELECT 1 FROM job_views WHERE {views_bad} LIMIT 1")
        _run_if(
            "DELETE FROM job_views WHERE id NOT IN "
            "(SELECT MIN(id) FROM job_views "
            "GROUP BY job_id, viewer_key, view_date)",
            "SELECT 1 FROM job_views "
            "GROUP BY job_id, viewer_key, view_date "
            "HAVING COUNT(*) > 1 LIMIT 1")

    # 2e4) Pending AI actions: orphan/NULL-user rows and expired
    # pending proposals are dead weight (confirm would 410 them);
    # delete at startup so the table cannot grow unboundedly.
    # Consumed/cancelled history rows are kept (audit/export).
    if has("pending_ai_actions"):
        pending_bad = "user_id IS NULL"
        if has("users"):
            pending_bad += (" OR NOT EXISTS (SELECT 1 FROM users u "
                            "WHERE u.id = pending_ai_actions.user_id)")
        _run_if(f"DELETE FROM pending_ai_actions WHERE {pending_bad}",
                f"SELECT 1 FROM pending_ai_actions WHERE {pending_bad} "
                "LIMIT 1")
        expired_pending = ("status = 'pending' AND (expires_at IS NULL "
                           "OR expires_at <= CURRENT_TIMESTAMP)")
        _run_if(
            f"DELETE FROM pending_ai_actions WHERE {expired_pending}",
            f"SELECT 1 FROM pending_ai_actions WHERE {expired_pending} "
            "LIMIT 1")
        # Duplicate live proposals (parallel chat turns before the
        # one-pending partial unique index existed): keep the newest
        # per user, cancel the rest so the index can be created and
        # no superseded card stays confirmable.
        dup_pending = (
            "status = 'pending' AND EXISTS ("
            "SELECT 1 FROM pending_ai_actions newer "
            "WHERE newer.user_id = pending_ai_actions.user_id "
            "AND newer.status = 'pending' "
            "AND (COALESCE(newer.created_at, CURRENT_TIMESTAMP) > "
            "COALESCE(pending_ai_actions.created_at, "
            "CURRENT_TIMESTAMP) "
            "OR (COALESCE(newer.created_at, CURRENT_TIMESTAMP) = "
            "COALESCE(pending_ai_actions.created_at, "
            "CURRENT_TIMESTAMP) AND newer.id > pending_ai_actions.id)))")
        _run_if(
            "UPDATE pending_ai_actions SET status = 'cancelled' "
            f"WHERE {dup_pending}",
            "SELECT 1 FROM pending_ai_actions "
            "WHERE status = 'pending' GROUP BY user_id "
            "HAVING COUNT(*) > 1 LIMIT 1")

    # 2f) Jobs client_request_id: '' means none; duplicate
    # (employer, client_request_id) rows keep the earliest idempotency
    # key and NULL out the rest so the unique index can be created
    # without deleting anyone's job.
    if has("jobs"):
        _run_if("UPDATE jobs SET client_request_id = NULL "
                "WHERE client_request_id = ''",
                "SELECT 1 FROM jobs WHERE client_request_id = '' LIMIT 1")
        _run_if(
            "UPDATE jobs SET client_request_id = NULL "
            "WHERE client_request_id IS NOT NULL AND id NOT IN "
            "(SELECT MIN(id) FROM jobs "
            "WHERE client_request_id IS NOT NULL "
            "GROUP BY employer_id, client_request_id)",
            "SELECT 1 FROM jobs WHERE client_request_id IS NOT NULL "
            "GROUP BY employer_id, client_request_id "
            "HAVING COUNT(*) > 1 LIMIT 1")
        # Legacy moderation '' means approved, consistently.
        _run_if("UPDATE jobs SET moderation_status = 'approved' "
                "WHERE moderation_status = ''",
                "SELECT 1 FROM jobs WHERE moderation_status = '' LIMIT 1")

    # 2g) Other orphans / detached references (NOT EXISTS throughout
    # so NULL foreign keys are handled, not silently skipped).
    if has("messages") and has("applications") and has("users"):
        msg_bad = (
            "NOT EXISTS (SELECT 1 FROM applications a "
            "WHERE a.id = messages.application_id) "
            "OR NOT EXISTS (SELECT 1 FROM users u "
            "WHERE u.id = messages.sender_id)")
        _run_if(f"DELETE FROM messages WHERE {msg_bad}",
                f"SELECT 1 FROM messages WHERE {msg_bad} LIMIT 1")
    if has("notifications") and has("users"):
        notif_bad = ("NOT EXISTS (SELECT 1 FROM users u "
                     "WHERE u.id = notifications.user_id)")
        _run_if(f"DELETE FROM notifications WHERE {notif_bad}",
                f"SELECT 1 FROM notifications WHERE {notif_bad} LIMIT 1")
        if has("applications"):
            detach = (
                "application_id IS NOT NULL AND NOT EXISTS "
                "(SELECT 1 FROM applications a "
                "WHERE a.id = notifications.application_id)")
            _run_if(
                "UPDATE notifications SET application_id = NULL "
                f"WHERE {detach}",
                f"SELECT 1 FROM notifications WHERE {detach} LIMIT 1")
    if has("contact_messages") and has("users"):
        for col in ("user_id", "replied_by"):
            detach = (f"{col} IS NOT NULL AND NOT EXISTS "
                      f"(SELECT 1 FROM users u "
                      f"WHERE u.id = contact_messages.{col})")
            _run_if(
                f"UPDATE contact_messages SET {col} = NULL "
                f"WHERE {detach}",
                f"SELECT 1 FROM contact_messages WHERE {detach} LIMIT 1")
    if has("verification_requests") and has("users"):
        detach = ("reviewed_by IS NOT NULL AND NOT EXISTS "
                  "(SELECT 1 FROM users u "
                  "WHERE u.id = verification_requests.reviewed_by)")
        _run_if(
            "UPDATE verification_requests SET reviewed_by = NULL "
            f"WHERE {detach}",
            f"SELECT 1 FROM verification_requests WHERE {detach} LIMIT 1")
    if has("admin_audit_logs") and has("users"):
        detach = ("admin_id IS NOT NULL AND NOT EXISTS "
                  "(SELECT 1 FROM users u "
                  "WHERE u.id = admin_audit_logs.admin_id)")
        _run_if(
            "UPDATE admin_audit_logs SET admin_id = NULL "
            f"WHERE {detach}",
            f"SELECT 1 FROM admin_audit_logs WHERE {detach} LIMIT 1",
            warn="admin_audit_logs.admin_id could not be detached for "
                 "deleted users (legacy NOT NULL?)")

    # M6: lowercase legacy mixed-case emails when no collision exists.
    if has("users"):
        _run_if(
            "UPDATE users SET email = LOWER(email) "
            "WHERE email <> LOWER(email) AND NOT EXISTS "
            "(SELECT 1 FROM users u2 WHERE u2.id <> users.id "
            "AND LOWER(u2.email) = LOWER(users.email))",
            "SELECT 1 FROM users WHERE email <> LOWER(email) LIMIT 1")

    # 3) Coalesce legacy NULLs: one guarded UPDATE per table.
    for table, defaults in _TABLE_COALESCE.items():
        cols = columns(table)
        if cols is None:
            continue
        usable = {c: d for c, d in defaults.items() if c in cols}
        if "created_at" in cols:
            usable["created_at"] = "CURRENT_TIMESTAMP"
        if not usable:
            continue
        where = " OR ".join(f"{c} IS NULL" for c in usable)
        sets = ", ".join(f"{c} = COALESCE({c}, {d})"
                         for c, d in usable.items())
        _run_if(f"UPDATE {table} SET {sets} WHERE {where}",
                f"SELECT 1 FROM {table} WHERE {where} LIMIT 1")
    # Tables without a coalesce map still get created_at repaired.
    for table in ("application_events", "saved_jobs", "blocked_users",
                  "job_views", "pending_ai_actions"):
        cols = columns(table)
        if cols and "created_at" in cols:
            _run_if(
                f"UPDATE {table} SET created_at = CURRENT_TIMESTAMP "
                "WHERE created_at IS NULL",
                f"SELECT 1 FROM {table} WHERE created_at IS NULL LIMIT 1")

    # 4) Timeline backfill PER APPLICATION (the old global NOT EXISTS
    # guard meant one existing event suppressed backfill for every
    # other application forever).
    if has("application_events") and has("applications"):
        # Valid applications only (NULL/orphan rows were deleted
        # above; this guard keeps the backfill safe even if a
        # cleanup statement failed and was only warned about).
        valid_app = ("a.job_id IS NOT NULL AND a.student_id IS NOT NULL")
        if has("jobs"):
            valid_app += (" AND EXISTS (SELECT 1 FROM jobs j "
                          "WHERE j.id = a.job_id)")
        if has("users"):
            valid_app += (" AND EXISTS (SELECT 1 FROM users u "
                          "WHERE u.id = a.student_id)")
        missing_event = (
            f"{valid_app} AND NOT EXISTS "
            "(SELECT 1 FROM application_events e "
            "WHERE e.application_id = a.id AND e.event = 'applied')")
        _run_if(
            "INSERT INTO application_events "
            "(application_id, event, actor_id, note, created_at) "
            "SELECT a.id, 'applied', a.student_id, NULL, "
            "COALESCE(a.created_at, CURRENT_TIMESTAMP) "
            f"FROM applications a WHERE {missing_event}",
            f"SELECT 1 FROM applications a WHERE {missing_event} "
            "LIMIT 1")

    # 5) Indexes for every table. Unique-index failure = a guarantee
    # is weakened: loud warning + /health, never silent.
    index_statements = [
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_applications_job_student "
         "ON applications (job_id, student_id)",
         "uq_applications_job_student index could NOT be created; "
         "duplicate-application protection is weakened."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_jobs_user_job "
         "ON saved_jobs (user_id, job_id)",
         "uq_saved_jobs_user_job index could NOT be created; "
         "duplicate saved-job protection is weakened."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS "
         "uq_jobs_employer_client_request "
         "ON jobs (employer_id, client_request_id)",
         "uq_jobs_employer_client_request index could NOT be created; "
         "job-post idempotency is weakened."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_blocked_users_pair "
         "ON blocked_users (blocker_id, blocked_id)",
         "uq_blocked_users_pair index could NOT be created."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower "
         "ON users (LOWER(email))",
         "uq_users_email_lower index could NOT be created (duplicate "
         "emails differing only by case?); email uniqueness relies on "
         "application checks until duplicates are merged."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_city_checks_name_lower "
         "ON city_checks (name_lower)",
         "uq_city_checks_name_lower index could NOT be created."),
        ("CREATE UNIQUE INDEX IF NOT EXISTS uq_job_views_job_viewer_day "
         "ON job_views (job_id, viewer_key, view_date)",
         "uq_job_views_job_viewer_day index could NOT be created; "
         "job-view dedupe is weakened."),
    ]
    plain_indexes = [
        ("ix_jobs_employer_id", "jobs", "employer_id"),
        ("ix_applications_job_id", "applications", "job_id"),
        ("ix_applications_student_id", "applications", "student_id"),
        ("ix_application_events_application_id",
         "application_events", "application_id"),
        ("ix_application_events_actor_id", "application_events",
         "actor_id"),
        ("ix_messages_application_id", "messages", "application_id"),
        ("ix_messages_sender_id", "messages", "sender_id"),
        ("ix_notifications_user_id", "notifications", "user_id"),
        ("ix_notifications_application_id", "notifications",
         "application_id"),
        ("ix_verification_requests_user_id", "verification_requests",
         "user_id"),
        ("ix_verification_files_request_id", "verification_files",
         "request_id"),
        ("ix_saved_jobs_user_id", "saved_jobs", "user_id"),
        ("ix_saved_jobs_job_id", "saved_jobs", "job_id"),
        ("ix_blocked_users_blocker_id", "blocked_users", "blocker_id"),
        ("ix_blocked_users_blocked_id", "blocked_users", "blocked_id"),
        ("ix_contact_messages_user_id", "contact_messages", "user_id"),
        ("ix_admin_audit_logs_admin_id", "admin_audit_logs", "admin_id"),
        ("ix_job_views_job_id", "job_views", "job_id"),
        ("ix_job_views_view_date", "job_views", "view_date"),
        ("ix_pending_ai_actions_expires_at", "pending_ai_actions",
         "expires_at"),
    ]
    for sql, warn in index_statements:
        table = sql.split(" ON ")[1].split(" ")[0].split("(")[0]
        if has(table):
            _run(sql, warn=warn)
    for name, table, col in plain_indexes:
        if has(table) and col in (columns(table) or set()):
            _run(f"CREATE INDEX IF NOT EXISTS {name} ON {table} ({col})")
    if has("pending_ai_actions"):
        _run("CREATE INDEX IF NOT EXISTS "
             "ix_pending_ai_actions_user_status "
             "ON pending_ai_actions (user_id, status)")
        _run("CREATE UNIQUE INDEX IF NOT EXISTS "
             "uq_pending_ai_action_one_pending_per_user "
             "ON pending_ai_actions (user_id) WHERE status = 'pending'",
             warn="uq_pending_ai_action_one_pending_per_user index "
                  "could NOT be created; parallel AI proposals are "
                  "only guarded by application checks.")
    # Composite/expression indexes for the hot list + lookup paths
    # (unread counts, pending-email clash checks, admin queues).
    for table, sql in (
        ("users", "CREATE INDEX IF NOT EXISTS ix_users_pending_email_lower "
                  "ON users (LOWER(pending_email))"),
        ("notifications",
         "CREATE INDEX IF NOT EXISTS ix_notifications_user_read "
         "ON notifications (user_id, is_read)"),
        ("messages",
         "CREATE INDEX IF NOT EXISTS ix_messages_app_sender_read "
         "ON messages (application_id, sender_id, is_read)"),
        ("verification_requests",
         "CREATE INDEX IF NOT EXISTS ix_verification_user_status "
         "ON verification_requests (user_id, status)"),
        ("jobs",
         "CREATE INDEX IF NOT EXISTS ix_jobs_moderation_created "
         "ON jobs (moderation_status, created_at)"),
        ("contact_messages",
         "CREATE INDEX IF NOT EXISTS ix_contact_messages_created "
         "ON contact_messages (created_at)"),
        ("admin_audit_logs",
         "CREATE INDEX IF NOT EXISTS ix_admin_audit_logs_created "
         "ON admin_audit_logs (created_at)"),
    ):
        if has(table):
            _run(sql)

    # Verification one-pending partial unique index (must cover
    # 'uploading' too; recreate an older pending-only version).
    if has("verification_requests"):
        predicate = ""
        try:
            for idx in inspector.get_indexes("verification_requests"):
                if idx.get("name") == "uq_verification_one_pending_per_user":
                    opts = idx.get("dialect_options") or {}
                    where = (opts["sqlite_where"] if "sqlite_where" in opts
                             else opts.get("postgresql_where"))
                    predicate = str(where) if where is not None else ""
        except Exception:
            predicate = ""
        if predicate and "uploading" not in predicate:
            _run("DROP INDEX IF EXISTS uq_verification_one_pending_per_user")
        _run(
            "CREATE UNIQUE INDEX IF NOT EXISTS "
            "uq_verification_one_pending_per_user "
            "ON verification_requests (user_id) "
            "WHERE status IN ('pending', 'uploading')",
            warn="uq_verification_one_pending_per_user index could NOT "
                 "be created; parallel verification submits are only "
                 "guarded by application checks.")

    # Storage cleanup for crash-orphan verification files (after DB).
    if orphan_file_metas:
        try:
            from .services import verification_storage as _vstorage
            for provider, key, rtype in orphan_file_metas:
                if key:
                    _vstorage.delete_file(provider, key, rtype or "image")
            print(f"🧹 Cleaned {len(orphan_file_metas)} orphan "
                  "verification file(s) at startup")
        except Exception as e:
            print(f"⚠️  Orphan verification file cleanup failed: {e}")


_ensure_schema_columns()

def _seed_admin_from_env():
    """Create/promote the PRIMARY admin account (is_primary_admin=True,
    cleared on every other user) from ADMIN_EMAIL / ADMIN_PASSWORD /
    ADMIN_NAME environment variables, so no shell access is needed (Render
    free plan has no shell). Set the variables in the Render dashboard,
    deploy/restart once, log in, then REMOVE ADMIN_PASSWORD from the
    environment — while it is set, every restart resets the admin password
    to that value."""
    email = (os.environ.get("ADMIN_EMAIL") or "").strip().lower()
    password = os.environ.get("ADMIN_PASSWORD") or ""
    if bool(email) != bool(password):
        print("🚨 CONFIG WARNING: only one of ADMIN_EMAIL / "
              "ADMIN_PASSWORD is set; admin seeding skipped.")
        return
    if not email or not password:
        return
    # Accepted trade-off, kept loud: while ADMIN_PASSWORD stays set,
    # EVERY restart resets the admin password to it (and revokes admin
    # sessions). Remove it from the environment after first login.
    print("🚨 CONFIG WARNING: ADMIN_PASSWORD is set — every restart "
          "resets the admin password to this value. Remove "
          "ADMIN_PASSWORD from the environment after logging in.")
    if len(password) < 8:
        print("⚠️  ADMIN_PASSWORD is shorter than 8 characters; admin not seeded.")
        return
    from .routers.admin import _weak_admin_password
    if _weak_admin_password(password):
        print("⚠️  ADMIN_PASSWORD is too common or predictable for an "
              "admin account; admin not seeded. Choose a stronger "
              "password (an existing admin account is unchanged).")
        return
    if len(password) > 200:
        print("⚠️  ADMIN_PASSWORD is longer than 200 characters; login "
              "works, but change-password will reject it as the "
              "current password. Use a shorter admin password.")
    try:
        from .database import SessionLocal
        from .models import User
        from .security import hash_password

        db = SessionLocal()
        try:
            from sqlalchemy import func as _func
            user = (db.query(User)
                    .filter(_func.lower(User.email) == email)
                    .order_by(User.id).first())
            if user:
                # Normalize stored casing if it cannot collide.
                clash = (db.query(User)
                         .filter(_func.lower(User.email) == email,
                                 User.id != user.id).first())
                if not clash:
                    user.email = email
                user.role = "admin"
                # The env-seeded account is THE primary admin.
                user.is_primary_admin = True
                user.password_hash = hash_password(password)
                user.is_verified = True
                user.verification_status = "verified"
                user.is_suspended = False
                user.suspension_reason = ""
                user.suspended_at = None
                # A deactivated account promoted by seeding must not
                # stay locked in the deactivated limited-login gate.
                user.is_deactivated = False
                user.pending_email = ""
                user.email_change_token = ""
                user.email_change_expires = None
                user.failed_login_attempts = 0
                user.lockout_until = None
                # Revoke sessions/links issued before promotion: an old JWT
                # must not silently become an admin token, and an
                # outstanding reset/verify link must not work on the admin.
                user.token_version = (getattr(user, "token_version", 0) or 0) + 1
                user.reset_token = None
                user.reset_expires = None
                user.verify_token = None
                user.verify_expires = None
                action = "promoted to admin"
            else:
                user = User(
                    email=email,
                    password_hash=hash_password(password),
                    full_name=(os.environ.get("ADMIN_NAME") or "ShiftHub Admin").strip(),
                    role="admin",
                    is_verified=True,
                    verification_status="verified",
                    is_suspended=False,
                    is_primary_admin=True,
                )
                db.add(user)
                action = "created"
            db.flush()  # user.id available for the clear-others update
            # Exactly one primary admin: seeding a (new) ADMIN_EMAIL
            # moves the flag; panel/script-created admins never get it.
            db.query(User).filter(
                User.id != user.id,
                User.is_primary_admin == True,  # noqa: E712
            ).update({User.is_primary_admin: False},
                     synchronize_session=False)
            db.commit()
            print(f"✅ Admin account {action}: {email} "
                  "(remove ADMIN_PASSWORD from the environment now)")
        finally:
            db.close()
    except Exception as e:
        print(f"⚠️  Admin seeding failed: {type(e).__name__}: {e}")


_seed_admin_from_env()


_is_dev = settings.APP_ENV.lower() == "development"
app = FastAPI(
    title=settings.APP_NAME,
    # No interactive API docs outside development.
    docs_url="/docs" if _is_dev else None,
    redoc_url="/redoc" if _is_dev else None,
    openapi_url="/openapi.json" if _is_dev else None,
)

@app.exception_handler(RequestValidationError)
async def _sanitized_validation_error(request: Request,
                                      exc: RequestValidationError):
    """422s must NEVER echo submitted input: pydantic/FastAPI include
    the raw `input` (and `ctx`) per error by default, which put the
    submitted password back into register/login/change-password/
    reset responses (and any log that records response bodies).
    Keep only loc/msg/type — the shape clients already parse."""
    return JSONResponse(status_code=422, content={"detail": [
        {"loc": list(err.get("loc") or []),
         "msg": err.get("msg") or "Invalid value",
         "type": err.get("type") or "value_error"}
        for err in exc.errors()]})


MAX_BODY_BYTES = 12 * 1024 * 1024  # ~12MB
# Verification submit legitimately carries 5 compressed photos + a
# document; it gets a larger aggregate cap (per-file and total caps in
# routers/verification.py still apply).
MAX_VERIFICATION_BODY_BYTES = 25 * 1024 * 1024


def _body_cap_for_path(path: str) -> int:
    if path.rstrip("/") == "/api/verification/submit":
        return MAX_VERIFICATION_BODY_BYTES
    return MAX_BODY_BYTES


class _BodyTooLarge(Exception):
    pass


class BodySizeLimitMiddleware:
    """Reject oversized request bodies before FastAPI parses/spools
    them — including chunked bodies with no Content-Length.

    Fast path: a truthful Content-Length over the cap is rejected
    immediately. Otherwise the receive channel is wrapped and bytes
    are counted as they stream in; crossing the cap aborts with 413
    (the app never finishes spooling/parsing the body)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        cap = _body_cap_for_path(scope.get("path", ""))
        content_length = None
        for name, value in scope.get("headers", []):
            if name.lower() == b"content-length":
                try:
                    content_length = int(value)
                except (TypeError, ValueError):
                    content_length = None
                break
        if content_length is not None and content_length > cap:
            await self._reject(scope, receive, send, cap)
            return
        if content_length is None and scope.get("method", "GET").upper() in (
                "POST", "PUT", "PATCH", "DELETE"):
            # Chunked / unknown length: buffer up to the cap BEFORE the
            # app sees the body. (Raising inside the app's body parser
            # gets swallowed into a generic 400 by Starlette, and a
            # truncated stream parses as a corrupt form — neither is a
            # clean 413.) Normal browser clients send Content-Length
            # and keep the zero-buffer streaming path below; memory
            # here is bounded by the cap.
            chunks = []
            received = 0
            while True:
                message = await receive()
                if message.get("type") == "http.disconnect":
                    return
                if message.get("type") != "http.request":
                    continue
                chunk = message.get("body", b"")
                received += len(chunk)
                if received > cap:
                    await self._reject(scope, receive, send, cap)
                    return
                chunks.append(chunk)
                if not message.get("more_body"):
                    break
            body = b"".join(chunks)
            replayed = False

            async def replay_receive():
                nonlocal replayed
                if not replayed:
                    replayed = True
                    return {"type": "http.request", "body": body,
                            "more_body": False}
                return {"type": "http.disconnect"}

            await self.app(scope, replay_receive, send)
            return

        received = 0
        response_started = False

        async def counting_receive():
            nonlocal received
            message = await receive()
            if message.get("type") == "http.request":
                received += len(message.get("body", b""))
                if received > cap:
                    raise _BodyTooLarge()
            return message

        async def tracking_send(message):
            nonlocal response_started
            if message.get("type") == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, counting_receive, tracking_send)
        except _BodyTooLarge:
            if response_started:
                raise
            await self._reject(scope, receive, send, cap)

    @staticmethod
    async def _reject(scope, receive, send, cap):
        response = JSONResponse(
            status_code=413,
            content={"detail": (
                f"Request body too large (maximum "
                f"{cap // (1024 * 1024)} MB). "
                "Please use smaller/compressed files.")},
        )
        await response(scope, receive, send)


app.add_middleware(BodySizeLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
    max_age=3600,
)

# NOTE: no public /uploads static mount. Resumes and verification files are
# served only through authenticated endpoints (legacy local resumes under
# uploads/resumes/ are read server-side by fetch_resume_bytes).

app.include_router(auth.router)
# Saved-jobs list (paginated) + public employer profile live in
# routers/jobs.py (GET /api/users/me/saved-jobs).
app.include_router(jobs.saved_jobs_router)
app.include_router(jobs.employers_router)
app.include_router(users.router)
app.include_router(jobs.router)
app.include_router(applications.router)
app.include_router(ai.router)
app.include_router(messages.router)
app.include_router(notifications.router)
app.include_router(verification.router)
app.include_router(admin.router)
app.include_router(contact.router)


@app.get("/")
def root():
    return {"app": settings.APP_NAME, "status": "ok"}


@app.get("/health")
def health():
    """Liveness + configuration booleans (never secret values, in any
    environment), so a misconfigured deploy (localhost email links,
    no Brevo/Cloudinary/AI, weak secret, failed migration index) is
    visible without log access. config_ok is computed honestly in
    development too: a default secret or missing email/Cloudinary/AI
    means config_ok=false with the reasons in warnings, even though
    the app still serves (HTTP 200 while the DB is up, so Render's
    health check does not kill a deploy over optional config).
    Deeper than SELECT 1: the core tables must actually exist."""
    config = {
        "production": settings.is_production,
        "database_type": settings.database_type,
        "database_configured": bool(
            (settings.DATABASE_URL or "").strip())
        and (settings.database_type != "sqlite"
             or not settings.is_production),
        "app_base_url_configured": settings.app_base_url_configured,
        "email_configured": settings.email_configured,
        "cloudinary_configured": settings.cloudinary_configured,
        "ai_configured": settings.ai_configured,
        # Honest strength check (default/whitespace/repeated/<16
        # non-space chars all count as NOT configured).
        "secret_configured": settings.secret_strength_ok,
        "secret_strength_ok": settings.secret_strength_ok,
        "migration_ok": not MIGRATION_WARNINGS,
    }
    warnings = list(settings.config_warnings()) + list(MIGRATION_WARNINGS)
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        inspector = inspect(engine)
        tables_ok = all(inspector.has_table(t)
                        for t in ("users", "jobs", "applications",
                                  "job_views", "pending_ai_actions"))
    except Exception:
        config["database_ok"] = False
        config["tables_ok"] = False
        return JSONResponse(status_code=503, content={
            "status": "unhealthy", "database": "down",
            "config": config, "config_ok": False,
            "warnings": warnings})
    config["database_ok"] = True
    config["tables_ok"] = tables_ok
    if not tables_ok:
        warnings = warnings + [
            "Core tables are missing from the database"]
        return JSONResponse(status_code=503, content={
            "status": "unhealthy", "database": "missing_tables",
            "config": config, "config_ok": False,
            "warnings": warnings})
    return {"status": "healthy", "database": "ok",
            "config": config,
            "config_ok": not warnings,
            "warnings": warnings}
