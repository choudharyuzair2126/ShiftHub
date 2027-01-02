"""AI assistant actions: apply to a job / post a job from chat.

Safety model:
- Only the CURRENT user message can trigger an action intent. History,
  job descriptions and bios are never intent sources (history is used
  only to resolve *which* job "that job" refers to, or to fill fields
  the user themselves gave earlier — and the confirmation summary
  shows exactly what will happen before anything executes).
- Nothing executes from chat alone: chat creates a server-side
  PendingAiAction proposal (bound to the user, 10-minute expiry,
  single-use); execution needs POST /api/ai/actions/{id}/confirm
  (buttons) or an exact 'yes'/'confirm'/'haan' chat message.
- Confirm reuses the real apply / job-create endpoint functions, so
  every rule (email-verified, published/active/unexpired, blocked
  pair, duplicate/withdrawn re-apply, city all-Pakistan validation,
  pay/shift/category/type allowlists, gibberish, pending moderation,
  client_request_id idempotency) is enforced by the same code as UI.
- Intent/field extraction: AI structured JSON when a provider is
  available (ai_service.extract_action_intent), merged over a
  deterministic parser so apply-by-title and 'post a job: ...' work
  with no AI at all. AI output is untrusted and fully re-validated;
  job existence/authorization are always verified in the DB.
"""
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import CITIES, looks_gibberish, validate_city
from ..models import (Application, BlockedUser, Job, PendingAiAction,
                      User, blocked_pair_exists, pkt_today)
from ..ratelimit import check_rate_limit
from ..schemas import JOB_CATEGORIES, JOB_TYPES, ApplicationCreate, JobCreate
from ..shift import normalize_shift
from . import ai_service

PROPOSAL_TTL = timedelta(minutes=10)
_CONFIRM_WORDS = {"yes", "confirm", "haan"}
_CITY_ALIASES = {"arif wala": "Arifwala", "dg khan": "Dera Ghazi Khan",
                 "di khan": "Dera Ismail Khan", "isb": "Islamabad",
                 "sahiwal city": "Sahiwal", "rahimyar khan": "Rahim Yar Khan"}
# Longest first so "Rahim Yar Khan" wins over "Khan"-length fragments.
_KNOWN_CITIES = sorted(set(CITIES) | set(_CITY_ALIASES.values()),
                       key=len, reverse=True)
_CATEGORY_SKILLS = {
    "Cafe": ["Customer service", "Communication"],
    "Restaurant": ["Customer service", "Teamwork"],
    "Retail": ["Customer service", "Cash handling"],
    "Tutoring": ["Subject knowledge", "Communication"],
    "Delivery": ["Driving", "Time management"],
    "Office": ["Computer skills", "Communication"],
    "Events": ["Communication", "Teamwork"],
    "General": ["Communication", "Teamwork"],
}


# ---------------------------------------------------------------------------
# Intent detection (current message only)
# ---------------------------------------------------------------------------

# Roman Urdu imperative variants users actually type: kar do / kardo /
# krdo / kar dein / karna hai ... Missing these was a live bug: "job
# post krdo" fell through to the Q&A LLM, which then hallucinated
# "job posted successfully" although nothing was created.
_KAR = (r"(?:kar\s*do|kardo|krdo|kar\s*dein|kar\s*den|kar\s*dijiye|"
        r"karna\s+hai|karni\s+hai|karna\s+chahta|karna\s+chahti)")
_POST_RE = re.compile(
    r"\b(post|create|publish|add)\b[^.\n]{0,40}\b(job|vacancy|posting|advert)\b"
    r"|\bjob post kar\b|\bpost\s+" + _KAR + r"\b"
    r"|\b(job|vacancy|posting)\b[^.\n]{0,30}\b(post|laga|lagaa|daal|dal|add)\s*"
    r"(?:kar\s*do|kardo|krdo|do|dein|den)\b"
    r"|\b(ye|isay|is\s+ko|isey)\b[^.\n]{0,25}\b(laga|daal|dal|post)\s*"
    r"(?:kar\s*do|kardo|krdo|do|dein|den)\b"
    r"|\b(laga|daal|dal)\s+(?:kar\s*do|kardo|krdo)\b"
    r"|\b(i (want|need) to hire|hire (a|an)|hiring (a|an)|looking for (a|an))\b"
    r"|\bhire\s+(?:karna|karni|karne)\b"
    r"|\bmujhe\b[^.\n]{0,60}\bchahiye\b"
    r"|\b(banda|worker|staff|employee|teacher|tutor|rider|waiter|"
    r"cashier|helper|salesman|salesperson)\s+chahiye\b", re.IGNORECASE)
_APPLY_RE = re.compile(
    r"^\s*(please\s+)?apply\b"
    r"|\bapply\s+" + _KAR + r"\b"
    r"|\bapply\b[^.\n]{0,30}\b(for me|kar\s*do|kar\s*dein|kardo|krdo)\b"
    r"|\b(apply|application)\s+(to|for|on)\b"
    r"|\bsubmit (my )?application\b|\bsign me up\b"
    r"|\bapply kar\b"
    r"|\bapplication\b[^.\n]{0,20}\b(bhej|submit)\s*"
    r"(?:kar\s*do|kardo|krdo|do|dein|den)?\b", re.IGNORECASE)
_QUESTION_RE = re.compile(
    r"^\s*(how|what|where|when|why|can i|do i|is it|steps|guide|"
    r"kaise|kaisay|kese|tareeqa|tarika)\b"
    r"|\b(kaise|kaisay|kese)\s+(karun|karoon|karu|karon|hoga|hogi)\b",
    re.IGNORECASE)


def _details_only_post(text: str, role: str) -> bool:
    """Employer sends just the details ("Quetta 300/hr 5-9 PM",
    "math teacher Quetta 300/hr evening") with no post verb. Only for
    a signed-in employer, only with a known city plus pay or a shift
    time, and never for a question — students/guests chatting about a
    city and pay stay Q&A."""
    if role != "employer" or "?" in text:
        return False
    if _QUESTION_RE.search(text):
        return False
    if not _known_city(text):
        return False
    has_pay = bool(_PAY_RE.search(text))
    has_time = bool(re.search(
        r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|to)\s*"
        r"\d{1,2}(?::\d{2})?\s*(?:am|pm)\b", text, re.IGNORECASE))
    return has_pay or has_time


def detect_intent(message: str, role: str = "") -> Optional[str]:
    """'apply_job' | 'post_job' | None from the current message only.
    How-to questions are Q&A, never actions."""
    text = " ".join(str(message or "").split())
    low = text.lower()
    if not text or low.rstrip(".!") in _CONFIRM_WORDS:
        return None
    if _QUESTION_RE.search(text) and "for me" not in low \
            and not re.search(r"\bapply to (that|this)\b", low) \
            and not re.search(r"\b(apply|post)\s+" + _KAR + r"\b", low):
        return None
    if re.search(r"\b(can i apply|jobs? (i|to) apply|where can i apply)\b", low):
        return None
    # "mujhe job/nokri chahiye" = I need a job (student), never a post.
    wants_job = bool(re.search(
        r"\b(need (a|an) job|job chahiye|nokri chahiye|naukri chahiye|"
        r"kaam chahiye)\b", low))
    if _POST_RE.search(text) and not wants_job:
        # "post a job so students can apply" is a post, not an apply.
        return "post_job"
    if _APPLY_RE.search(text):
        return "apply_job"
    if _details_only_post(text, role):
        return "post_job"
    return None


# ---------------------------------------------------------------------------
# Deterministic field parsing
# ---------------------------------------------------------------------------

_KV_KEYS = ("cover note", "job type", "title", "city", "pay", "salary",
            "tankhwah", "tankha", "shift", "time", "timing", "category",
            "type", "skills", "description", "address", "deadline", "note")
# Labels users also write without a colon ("pay 400/hr city: Karachi",
# "time 5-9PM"). Restricted to value-shaped labels so prose like
# "evening shift" or a title containing "type" is not eaten.
_KV_BARE_KEYS = ("pay", "salary", "tankhwah", "tankha", "time",
                 "timing", "shift", "city")
# Long free-text values may legitimately contain commas; they end at
# the next label or a newline instead of the first comma.
_KV_LONG_KEYS = ("description", "cover note", "note", "address",
                 "skills")


def _kv_pairs(text: str) -> dict:
    """'Title: Math teacher , pay 400/hr city: Karachi, Time: 5-9PM'
    -> dict. Each value ends at a comma/semicolon/newline or at the
    next known label (colon or bare), whichever comes first, so a
    following label is never swallowed into the previous value."""
    text = text or ""
    out = {}
    pattern = re.compile(
        r"\b(?P<key>" + "|".join(_KV_KEYS) + r")\s*:\s*"
        r"|\b(?P<bare>" + "|".join(_KV_BARE_KEYS) + r")\s+"
        r"(?=[\dA-Z])",
        re.IGNORECASE)
    matches = list(pattern.finditer(text))
    for i, m in enumerate(matches):
        key = (m.group("key") or m.group("bare")).lower()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        raw = text[m.end():end]
        if key in _KV_LONG_KEYS:
            raw = raw.split("\n", 1)[0]
        else:
            raw = re.split(r"[,;\n]", raw, maxsplit=1)[0]
        value = raw.strip(" ,;\n")
        if value and key not in out:
            out[key] = value
    return out


def _known_city(text: str) -> str:
    low = f" {str(text or '').lower()} "
    for alias, canonical in _CITY_ALIASES.items():
        if re.search(r"\b" + re.escape(alias) + r"\b", low):
            return canonical
    for city in _KNOWN_CITIES:
        if re.search(r"\b" + re.escape(city.lower()) + r"\b", low):
            return city
    return ""


# Pay as employers actually write it: "400/hr", "Rs 30,000/month",
# "30k/month", "salary 30k", "give salary 30k per month",
# "tankhwah 35k", "1.5 lakh monthly", "800/day". A bare amount with
# no unit/multiplier only counts after a pay word (salary/pay/
# tankhwah), so shift times ("5 to 12pm") are never read as pay.
_PAY_AMOUNT = r"\d[\d,]*(?:\.\d+)?\s*(?:k|lakh|lac|hazar|thousand)?"
_PAY_UNIT = (r"(?:/\s*(?:hr|hour|day|week|month)"
             r"|per\s+(?:hour|day|week|month)"
             r"|hourly|daily|weekly|monthly)")
_PAY_RE = re.compile(
    r"(negotiable"
    # Pay word + amount, unit optional: "salary 30k", "tankhwah 35000"
    r"|\b(?:salary|pay|tankhwah|tankha|wages?)\b\s*(?:is|:|=)?\s*"
    r"(?:rs\.?|pkr)?\s*" + _PAY_AMOUNT +
    r"(?:\s*-\s*(?:rs\.?|pkr)?\s*" + _PAY_AMOUNT + r")?"
    r"(?:\s*" + _PAY_UNIT + r")?"
    # Amount with k/lakh multiplier, unit optional: "30k", "1.5 lakh/month"
    r"|(?:rs\.?|pkr)?\s*\d[\d,]*(?:\.\d+)?\s*(?:k|lakh|lac|hazar|thousand)\b"
    r"(?:\s*-\s*(?:rs\.?|pkr)?\s*" + _PAY_AMOUNT + r")?"
    r"(?:\s*" + _PAY_UNIT + r")?"
    # Plain amount must carry a unit: "400/hr", "Rs 30,000 per month"
    r"|(?:rs\.?|pkr)?\s*\d[\d,]*\s*"
    r"(?:-\s*(?:rs\.?|pkr)?\s*\d[\d,]*)?\s*" + _PAY_UNIT + r")",
    re.IGNORECASE)
_UNIT = {"hr": "/hr", "hour": "/hr", "hourly": "/hr", "day": "/day",
         "daily": "/day", "week": "/week", "weekly": "/week",
         "month": "/month", "monthly": "/month"}
_MULTIPLIER = {"k": 1000, "thousand": 1000, "hazar": 1000,
               "lakh": 100000, "lac": 100000}


def _normalize_pay(raw: str) -> str:
    """'400 per hour' / 'salary 30k/month' / 'Rs. 40,000 per month'
    -> 'Rs 400/hr' / 'Rs 30000/month' / 'Rs 40000/month'. Employer-
    given pay is always used as given; '' only when nothing pay-like
    is present (caller may then suggest)."""
    text = " ".join(str(raw or "").split())
    if text.lower() == "negotiable":
        return "Negotiable"
    m = _PAY_RE.search(text)
    if not m:
        # Bare amount only counts as pay in an explicit pay: field.
        amounts = re.findall(r"\d[\d,]*", text)
        if amounts and re.fullmatch(r"(rs\.?|pkr)?\s*\d[\d,]*", text,
                                    re.IGNORECASE):
            amount = int(amounts[0].replace(",", ""))
            return f"Rs {amount}/hr" if amount < 2000 else f"Rs {amount}/month"
        return ""
    found = m.group(1)
    if found.lower() == "negotiable":
        return "Negotiable"
    parts = re.findall(
        r"(\d[\d,]*(?:\.\d+)?)\s*(k|lakh|lac|hazar|thousand)?\b",
        found, re.IGNORECASE)
    amounts = []
    for num, mult in parts:
        value = float(num.replace(",", ""))
        if mult:
            value *= _MULTIPLIER[mult.lower()]
        amounts.append(value)
    # "30-35k/month": the trailing k applies to both ends.
    if len(amounts) == 2 and not parts[0][1] and parts[1][1] \
            and amounts[0] < 1000:
        amounts[0] *= _MULTIPLIER[parts[1][1].lower()]
    amounts = [str(int(round(a))) for a in amounts]
    unit_m = re.search(
        r"(?:/|per\s+)(hr|hour|day|week|month)\b"
        r"|\b(hourly|daily|weekly|monthly)\b", found, re.IGNORECASE)
    if unit_m:
        unit = _UNIT[(unit_m.group(1) or unit_m.group(2)).lower()]
    elif re.search(r"\b(salary|tankhwah|tankha)\b", found, re.IGNORECASE):
        unit = "/month"  # salary/tankhwah is monthly unless stated
    elif re.search(r"\b(k|lakh|lac|hazar|thousand)\b", found,
                   re.IGNORECASE):
        unit = "/month"  # bare "30k" from an employer means monthly
    else:
        unit = "/hr" if int(amounts[0]) < 2000 else "/month"
    return f"Rs {'-'.join(amounts)}{unit}"


def _parse_shift(text: str, kv: dict) -> str:
    # "Time: 5-9PM" is a shift, same as "Shift: ...".
    for key in ("shift", "time", "timing"):
        if kv.get(key):
            return kv[key].strip()
    m = re.search(
        r"\b(morning|afternoon|evening|night|flexible|weekend)s?\b"
        r"(?:\s+shift)?(?:\s*\(?\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?"
        r"\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*\)?)?",
        text or "", re.IGNORECASE)
    if m:
        # "evening shift" -> "Evening"; timed forms keep their times.
        return re.sub(r"\s+shift\b", "", " ".join(m.group(0).split()),
                      flags=re.IGNORECASE)
    # Meridiem on either side: "5 PM-9", "5-9PM", "5 PM-9 PM".
    m = re.search(
        r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:-|–|to)\s*"
        r"\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b"
        r"|\b\d{1,2}(?::\d{2})?\s*(?:-|–|to)\s*"
        r"\d{1,2}(?::\d{2})?\s*(?:am|pm)\b", text or "", re.IGNORECASE)
    return " ".join(m.group(0).split()) if m else ""


def _allowlisted(text: str, allowlist, kv_value: str = "") -> str:
    if kv_value:
        for item in allowlist:
            if item.lower() == kv_value.strip().lower():
                return item
        return kv_value.strip()  # invalid: schema validation will reject
    for item in allowlist:
        if item != "General" and re.search(
                r"\b" + re.escape(item.lower()) + r"\b",
                str(text or "").lower()):
            return item
    return ""


def _clean_title(raw: str) -> str:
    title = " ".join(str(raw or "").split()).strip(" ,.;:-")
    title = re.sub(r"^(a|an|the)\s+", "", title, flags=re.IGNORECASE)
    title = re.sub(r"\s+(job|vacancy|posting|position)$", "", title,
                   flags=re.IGNORECASE)
    city = _known_city(title)
    if city:
        title = re.sub(r"\s+in\s+" + re.escape(city) + r"$", "", title,
                       flags=re.IGNORECASE).strip(" ,.;:-")
    if title.lower() in ("job", "vacancy", "posting", "that", "this",
                         "it", "that one", "this one", "",
                         "krdo", "kardo", "kar do", "kar dein", "laga do",
                         "daal do", "post", "apply"):
        return ""
    return (title[:1].upper() + title[1:])[:150]


def _clean_post_title(candidate: str, message: str = "") -> str:
    """One-sentence posts put everything in one line ("math teacher
    Quetta 300/hr 5-9 PM"); the whole line must not become the title.
    Strip the pay segment, shift/time segment, period words and the
    city named in the message from the title candidate."""
    title = str(candidate or "")
    title = _PAY_RE.sub(" ", title)
    title = re.sub(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|to)\s*"
                   r"\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b", " ", title,
                   flags=re.IGNORECASE)
    title = re.sub(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b", " ", title,
                   flags=re.IGNORECASE)
    title = re.sub(r"\b(give|giving|pay|salary|tankhwah|tankha|rs|pkr|per|hour|hr|monthly|daily|weekly|hourly)\b", " ", title,
                   flags=re.IGNORECASE)
    # The city actually named in the message (or in the candidate).
    for city in {_known_city(message), _known_city(candidate)} - {""}:
        title = re.sub(r"\b" + re.escape(city) + r"\b", " ", title,
                       flags=re.IGNORECASE)
    title = re.split(r"[,;]", title)[0]
    # Trailing shift-period / filler words only ("math teacher
    # evening", "math teacher in"), so real titles like
    # "Night Watchman" survive.
    title = re.sub(
        r"(\s+\b(morning|afternoon|evening|night|flexible|weekend|"
        r"shift|mein|in|at|job|post|krdo|kardo)\b)+\s*$", "", title,
        flags=re.IGNORECASE)
    title = re.sub(r"\b(morning|afternoon|evening|night|flexible|"
                   r"weekend)\s+shift\b", " ", title, flags=re.IGNORECASE)
    return _clean_title(title)


def _ai_fields(message: str, role: str) -> dict:
    """AI-extracted fields (untrusted, capped) or {} without a provider."""
    try:
        data = ai_service.extract_action_intent(message, role)
    except Exception:
        data = None
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, cap in (("job_title", 150), ("title", 150), ("city", 80),
                     ("pay", 60), ("shift", 60), ("category", 60),
                     ("job_type", 40), ("description", 5000),
                     ("address", 200), ("cover_note", 2000)):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()[:cap]
    if isinstance(data.get("job_id"), int):
        out["job_id"] = data["job_id"]
    skills = data.get("required_skills")
    if isinstance(skills, list):
        out["required_skills"] = [str(s).strip()[:60] for s in skills
                                  if str(s).strip()][:15]
    return out


# ---------------------------------------------------------------------------
# Proposal storage
# ---------------------------------------------------------------------------

def _proposal_dict(row: PendingAiAction) -> dict:
    expires = row.expires_at or datetime.utcnow()
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    return {"id": row.id, "type": row.type, "summary": row.summary,
            "details": row.details or {}, "expires_at": expires.isoformat()}


def _create_proposal(db: Session, user: User, type_: str, payload: dict,
                     summary: str, details: dict) -> dict:
    check_rate_limit(f"ai-action-proposal:user:{user.id}", 10)
    # A new proposal supersedes any earlier pending one for this user,
    # so a later exact 'yes' can only confirm the latest summary shown.
    # The DB partial unique index (one pending per user) is the real
    # guard under parallel chat turns: if another turn inserted first,
    # cancel theirs and retry so exactly one live proposal remains.
    for _attempt in range(3):
        db.execute(update(PendingAiAction)
                   .where(PendingAiAction.user_id == user.id,
                          PendingAiAction.status == "pending")
                   .values(status="cancelled"))
        row = PendingAiAction(
            id=str(uuid.uuid4()), user_id=user.id, type=type_,
            payload=payload, summary=summary, details=details,
            status="pending",
            expires_at=datetime.utcnow() + PROPOSAL_TTL)
        db.add(row)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            continue
        db.refresh(row)
        return _proposal_dict(row)
    raise HTTPException(
        409, "Another action proposal was just created. "
             "Please review that one first.")


def _reply(text: str, proposal: Optional[dict] = None) -> dict:
    out = {"reply": text}
    if proposal is not None:
        out["action_proposal"] = proposal
    return out


# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------

def _published_jobs(db: Session, viewer: User):
    """Live jobs a student may apply to: approved (legacy NULL/''
    counts), active, unexpired, employer not suspended/deactivated,
    and not in a block pair with the viewer."""
    filters = [
        or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
        or_(Job.moderation_status == "approved",
            Job.moderation_status.is_(None),
            Job.moderation_status == ""),
        or_(Job.deadline.is_(None), Job.deadline >= pkt_today()),
        or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
        or_(User.is_deactivated == False,  # noqa: E712
            User.is_deactivated.is_(None)),
    ]
    jobs = (db.query(Job).join(User, Job.employer_id == User.id)
            .filter(*filters)
            .order_by(Job.created_at.desc(), Job.id.desc())
            .limit(500).all())
    if not jobs:
        return []
    # One query for every block pair touching the viewer (was one
    # blocked_pair_exists query per job).
    blocked_ids = set()
    for blocker, blocked in db.query(
            BlockedUser.blocker_id, BlockedUser.blocked_id).filter(
            or_(BlockedUser.blocker_id == viewer.id,
                BlockedUser.blocked_id == viewer.id)).all():
        blocked_ids.add(blocked if blocker == viewer.id else blocker)
    return [j for j in jobs if j.employer_id not in blocked_ids]


def _published_job_by_id(db: Session, viewer: User, job_id: int):
    """Single live job by id with the same visibility rules as
    _published_jobs — an explicit '#123' must work even when the job
    is older than the newest-500 title-search window."""
    job = (db.query(Job).join(User, Job.employer_id == User.id)
           .filter(Job.id == job_id,
                   or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                   or_(Job.moderation_status == "approved",
                       Job.moderation_status.is_(None),
                       Job.moderation_status == ""),
                   or_(Job.deadline.is_(None),
                       Job.deadline >= pkt_today()),
                   or_(User.is_suspended == False,  # noqa: E712
                       User.is_suspended.is_(None)),
                   or_(User.is_deactivated == False,  # noqa: E712
                       User.is_deactivated.is_(None)))
           .first())
    if job is None or blocked_pair_exists(db, viewer.id, job.employer_id):
        return None
    return job


def _job_line(job: Job) -> str:
    employer = job.employer
    company = (getattr(employer, "company_name", "") or
               getattr(employer, "full_name", "") or "Employer")
    return (f"#{job.id} {job.title} at {company}, {job.city}"
            f" — {job.pay or 'pay not listed'}")


def _norm(text: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", str(text or "").lower()))


def _match_jobs(jobs, phrase: str, city: str):
    """(matches, city_mismatch): title-phrase matches, narrowed by
    city when one was named."""
    phrase_n = _norm(phrase)
    if not phrase_n:
        return [], []
    scored = []
    phrase_tokens = set(phrase_n.split())
    for job in jobs:
        title_n = _norm(job.title)
        if title_n == phrase_n or phrase_n in title_n or title_n in phrase_n:
            score = 3
        else:
            overlap = len(phrase_tokens & set(title_n.split()))
            score = 2 if overlap and overlap >= min(2, len(phrase_tokens)) \
                else (1 if overlap else 0)
        if score:
            scored.append((score, job))
    if not scored:
        return [], []
    top = max(s for s, _ in scored)
    matches = [j for s, j in scored if s == top]
    if city:
        in_city = [j for j in matches if j.city.lower() == city.lower()]
        if in_city:
            return in_city, []
        return [], matches
    return matches, []


def _resolve_apply_job(db, user, message, history, ai):
    """(job, error_reply). Exactly one of the two is set, unless the
    error reply lists ambiguous matches."""
    jobs = _published_jobs(db, user)
    kv = _kv_pairs(message)

    # 1) Explicit id in the current message (AI-extracted id counts
    # only if the digits really are in the message).
    job_id = None
    m = re.search(r"#\s*(\d+)|\bjob\s*(?:id\s*)?#?\s*(\d+)\b",
                  message, re.IGNORECASE)
    if m:
        job_id = int(m.group(1) or m.group(2))
    elif ai.get("job_id") and str(ai["job_id"]) in message:
        job_id = ai["job_id"]
    if job_id is not None:
        job = _published_job_by_id(db, user, job_id)
        if job is not None:
            return job, None
        return None, _reply(
            f"Job #{job_id} is not available to apply to right now "
            "(it may be closed, expired, or not published yet). "
            "Tell me the job title and city and I will look again.")

    # 2) Title (+city) named in the current message.
    phrase = ""
    quoted = re.search(r"[\"'“]([^\"'”]{3,80})[\"'”]", message)
    if quoted:
        phrase = quoted.group(1)
    if not phrase:
        m = re.search(
            r"\bapply\s+(?:to|for|on)\s+(?:the\s+|that\s+|this\s+|a\s+|an\s+)?"
            r"(.+?)(?=\s+in\s+[A-Z]|\s*[,.;]|\s+cover note\b|\s+note\s*:"
            r"|\s+please\b|$)", message, re.IGNORECASE)
        if m:
            phrase = m.group(1)
    phrase = _clean_title(phrase)
    if not phrase and ai.get("job_title"):
        phrase = _clean_title(ai["job_title"])
    city = _known_city(message) or _known_city(ai.get("city", ""))
    if not phrase:
        # Roman Urdu order: "is job mein apply krdo, math teacher
        # Quetta" — strip the imperative/filler and the city, what is
        # left (short phrase) is the title being referred to.
        rest = re.sub(
            r"\b(apply|application|krdo|kardo|kar|do|dein|is|iss|job|"
            r"mein|par|please|mujhe|ke|liye|to|for|the|that|this)\b",
            " ", message, flags=re.IGNORECASE)
        if city:
            rest = re.sub(r"\b" + re.escape(city) + r"\b", " ", rest,
                          flags=re.IGNORECASE)
        rest = " ".join(re.findall(r"[A-Za-z][A-Za-z&/ -]*", rest)).strip()
        if rest and len(rest.split()) <= 5:
            phrase = _clean_title(rest)
    if phrase:
        matches, elsewhere = _match_jobs(jobs, phrase, city)
        if len(matches) == 1:
            return matches[0], None
        if len(matches) > 1:
            lines = "\n".join(_job_line(j) for j in matches[:5])
            return None, _reply(
                f"I found more than one matching job. Which one should "
                f"I apply to? Reply with its number (like #{matches[0].id}) "
                f"or its city:\n{lines}")
        if elsewhere:
            lines = "\n".join(_job_line(j) for j in elsewhere[:5])
            return None, _reply(
                f"I could not find a '{phrase}' job in {city} right now. "
                f"Matching jobs in other cities:\n{lines}\n"
                "ShiftHub works in all cities in Pakistan — tell me if "
                "you want one of these.")
        return None, _reply(
            f"I could not find a published '{phrase}' job"
            + (f" in {city}" if city else "")
            + " right now. Check the exact title/city, or ask me to "
              "show current jobs first.")

    # 3) "apply to that job" — resolve the reference from history.
    # History can only point at a job; the DB check above (published,
    # unexpired, employer live, not blocked) and the confirmation
    # summary are what make this safe.
    for turn in reversed(history or []):
        content = str(turn.get("content") or "")
        m = re.search(r"#\s*(\d+)", content)
        if m:
            job = _published_job_by_id(db, user, int(m.group(1)))
            if job is not None:
                return job, None
        mentioned = [j for j in jobs
                     if _norm(j.title) and _norm(j.title) in _norm(content)]
        if len(mentioned) == 1:
            return mentioned[0], None
        if len(mentioned) > 1:
            lines = "\n".join(_job_line(j) for j in mentioned[:5])
            return None, _reply(
                "Which of these should I apply to? Reply with its "
                f"number:\n{lines}")
    return None, _reply(
        "Which job should I apply to? Tell me the job title and city "
        "(for example: apply to the Barista job in Lahore), or ask me "
        "to show current jobs first.")


def _apply_proposal(db, user, message, history):
    ai = _ai_fields(message, user.role)
    job, error = _resolve_apply_job(db, user, message, history, ai)
    if error is not None:
        return error
    existing = (db.query(Application)
                .filter(Application.job_id == job.id,
                        Application.student_id == user.id).first())
    if existing and existing.status != "withdrawn":
        return _reply(
            f"You have already applied to {_job_line(job)} "
            f"(status: {existing.status}), so I did not apply again.")
    kv = _kv_pairs(message)
    cover_note = (kv.get("cover note") or kv.get("note")
                  or ai.get("cover_note") or "")[:2000].strip()
    if not cover_note:
        m = re.search(r"\bsaying[: ]+(.+)$", message, re.IGNORECASE)
        if m:
            cover_note = m.group(1).strip(" .")[:2000]
    employer = job.employer
    company = (getattr(employer, "company_name", "") or
               getattr(employer, "full_name", "") or "Employer")
    reapply = bool(existing and existing.status == "withdrawn")
    summary = (f"{'Re-apply' if reapply else 'Apply'} to {job.title} at "
               f"{company}, {job.city} — {job.pay or 'pay not listed'}"
               + (f", shift {normalize_shift(job.shift)}" if job.shift else "")
               + (f". Cover note: \"{cover_note}\"" if cover_note else "")
               + ".")
    details = {"job_id": job.id, "title": job.title, "company": company,
               "city": job.city, "pay": job.pay or "",
               "shift": normalize_shift(job.shift) if job.shift else "",
               "category": job.category or "General",
               "job_type": job.job_type or "Part-time",
               "cover_note": cover_note, "reapply": reapply}
    proposal = _create_proposal(
        db, user, "apply_job",
        {"job_id": job.id, "cover_note": cover_note}, summary, details)
    return _reply(
        summary + " Tap Confirm and I will submit your application, "
        "or Cancel. This expires in 10 minutes.", proposal)


# ---------------------------------------------------------------------------
# Post a job
# ---------------------------------------------------------------------------

def _post_title(message: str, kv: dict) -> str:
    if kv.get("title"):
        return _clean_post_title(kv["title"], message)
    m = re.search(r":\s*(.+)$", message)
    if m and re.search(r"\b(post|create|publish|add|laga|daal|hire)\b",
                       message, re.IGNORECASE):
        segment = re.split(r"[,;]", m.group(1))[0]
        title = _clean_post_title(re.split(r"\s+in\s+", segment,
                                      flags=re.IGNORECASE)[0], message)
        if title:
            return title
    m = re.search(
        r"\b(?:post|create|publish|add)\s+(?:a\s+|an\s+|the\s+)?"
        r"(?:job|vacancy|posting|advert)?\s*(?:for\s+(?:a\s+|an\s+)?)?"
        r"(.+?)(?=\s+in\s+[A-Z]|\s*[,.;:]|\s+(?:give|salary|tankhwah|pay)\b|\s+shift\b|$)",
        message, re.IGNORECASE)
    if m:
        title = _clean_post_title(m.group(1), message)
        if title:
            return title
    m = re.search(
        r"\b(?:hire|hiring|need|looking for|chahiye)\s+(?:a\s+|an\s+)?"
        r"(.+?)(?=\s+in\s+[A-Z]|\s*[,.;:]|\s+(?:give|salary|tankhwah|pay)\b|\s+shift\b|$)",
        message, re.IGNORECASE)
    if m:
        title = _clean_post_title(m.group(1), message)
        if title:
            return title
    # "hire karna hai math teacher" / "math teacher chahiye Quetta mein"
    m = re.search(
        r"\bhire\s+(?:karna|karni)\s+(?:hai\s+)?(?:a\s+|an\s+|ek\s+)?"
        r"(.+?)(?=\s+in\s+[A-Z]|\s+mein\b|\s*[,.;:]|\s+(?:give|salary|tankhwah|pay)\b|$)",
        message, re.IGNORECASE)
    if m:
        title = _clean_post_title(m.group(1), message)
        if title:
            return title
    m = re.search(
        r"^(?:mujhe\s+|mujhay\s+|ek\s+|a\s+|an\s+)?(.+?)\s+chahiye\b",
        message, re.IGNORECASE)
    if m:
        title = _clean_post_title(m.group(1), message)
        if title:
            return title
    # Details-only message ("math teacher Quetta 300/hr evening"):
    # whatever is left after removing city/pay/shift/filler is the
    # title, when it is a short phrase. "Quetta 300/hr 5-9 PM" leaves
    # nothing, so the assistant asks for the title instead.
    if _known_city(message) and (_PAY_RE.search(message) or re.search(
            r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b", message, re.IGNORECASE)):
        rest = _PAY_RE.sub(" ", message)
        rest = re.sub(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|to)\s*"
                      r"\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b", " ", rest,
                      flags=re.IGNORECASE)
        city = _known_city(rest)
        if city:
            rest = re.sub(r"\b" + re.escape(city) + r"\b", " ", rest,
                          flags=re.IGNORECASE)
        rest = re.sub(
            r"\b(morning|afternoon|evening|night|flexible|weekend|shift|"
            r"job|post|krdo|kardo|kar|do|mein|in|at|rs|pkr|per|hour|hr|give|salary|tankhwah|tankha|pay|monthly)\b",
            " ", rest, flags=re.IGNORECASE)
        rest = " ".join(re.findall(r"[A-Za-z][A-Za-z&/ -]*", rest)).strip()
        if rest and len(rest.split()) <= 5:
            return _clean_post_title(rest, message)
    # Short freeform answer in a post flow ("Math Teacher" after the
    # assistant asked for title/city). City/pay-only answers clean to
    # empty, so they never become a title.
    if "?" not in message and len(message.split()) <= 5 \
            and not _QUESTION_RE.search(message):
        title = _clean_post_title(
            re.sub(r"\b(post|create|publish|add|job|vacancy|a|an|the|"
                   r"krdo|kardo|kar|do|please)\b", " ", message,
                   flags=re.IGNORECASE), message)
        if title and title.lower() not in (
                "yes", "no", "ok", "thanks", "thank you", "shukriya",
                "cancel", "haan"):
            return title
    return ""


def _post_fields(message: str, history, ai: dict) -> dict:
    """Employer-given fields from the current message, then the user's
    own earlier turns for anything missing, then AI extraction.
    Assistant turns are never a field source."""
    texts = [message] + [str(h.get("content") or "")
                         for h in reversed(history or [])
                         if h.get("role") == "user"]
    fields = {"title": "", "city": "", "pay": "", "shift": "",
              "category": "", "job_type": "", "description": "",
              "address": "", "deadline": "", "required_skills": []}
    for text in texts:
        kv = _kv_pairs(text)
        if not fields["title"]:
            fields["title"] = _post_title(text, kv)
        if not fields["city"]:
            kv_city = kv.get("city") or ""
            # A kv city carrying label/comma remnants ("Karachi,
            # Time: 5-9PM") must not shadow the real known city.
            if kv_city and ("," in kv_city or ":" in kv_city):
                kv_city = _known_city(kv_city) or kv_city
            fields["city"] = (kv_city or _known_city(text)
                              or _city_capture(text))
        if not fields["pay"]:
            # Full text first: kv values split at commas, which would
            # truncate "salary Rs 40,000 per month" to "Rs 40".
            fields["pay"] = _normalize_pay(text) or _normalize_pay(
                kv.get("pay") or kv.get("salary")
                or kv.get("tankhwah") or kv.get("tankha") or "")
        if not fields["shift"]:
            fields["shift"] = _parse_shift(text, kv)
        if not fields["category"]:
            fields["category"] = _allowlisted(text, JOB_CATEGORIES,
                                              kv.get("category", ""))
        if not fields["job_type"]:
            fields["job_type"] = _allowlisted(
                text, JOB_TYPES, kv.get("job type") or kv.get("type", ""))
        if not fields["description"] and kv.get("description"):
            fields["description"] = kv["description"][:5000]
        if not fields["address"] and kv.get("address"):
            fields["address"] = kv["address"][:200]
        if not fields["deadline"] and kv.get("deadline"):
            m = re.search(r"\d{4}-\d{2}-\d{2}", kv["deadline"])
            fields["deadline"] = m.group(0) if m else ""
        if not fields["required_skills"] and kv.get("skills"):
            fields["required_skills"] = [
                s.strip()[:60] for s in re.split(r",|\band\b", kv["skills"])
                if s.strip()][:15]
    # AI extraction fills only what deterministic parsing missed.
    if not fields["title"] and ai.get("title"):
        fields["title"] = _clean_post_title(ai["title"], message)
    if not fields["city"] and ai.get("city"):
        fields["city"] = ai["city"]
    if not fields["pay"] and ai.get("pay"):
        fields["pay"] = _normalize_pay(ai["pay"])
    if not fields["shift"] and ai.get("shift"):
        fields["shift"] = ai["shift"]
    if not fields["category"] and ai.get("category"):
        fields["category"] = _allowlisted("", JOB_CATEGORIES, ai["category"])
    if not fields["job_type"] and ai.get("job_type"):
        fields["job_type"] = _allowlisted("", JOB_TYPES, ai["job_type"])
    if not fields["description"] and ai.get("description"):
        fields["description"] = ai["description"]
    if not fields["address"] and ai.get("address"):
        fields["address"] = ai["address"]
    if not fields["required_skills"] and ai.get("required_skills"):
        fields["required_skills"] = ai["required_skills"]
    return fields


def _city_capture(text: str) -> str:
    """'in Zxqwville' style capture for a city not in the known list;
    validate_city() decides whether it is real (all-Pakistan list +
    AI check). Capitalized phrase only, to avoid eating prose."""
    m = re.search(r"\bin\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b", text or "")
    if m and m.group(1).lower() not in ("the", "a", "an"):
        return m.group(1)
    return ""


def _draft_description_skills(fields: dict):
    """AI draft fills description/skills ONLY (employer fields stay
    authoritative). Deterministic template when AI is unavailable so
    posting still works; invents no location/benefits."""
    description = fields["description"]
    skills = fields["required_skills"]
    if description and skills:
        return description, skills
    if not description:
        try:
            draft = ai_service.generate_job_draft(
                title=fields["title"], pay=fields["pay"],
                city=fields["city"], category=fields["category"],
                job_type=fields["job_type"], shift=fields["shift"],
                address=fields["address"])
            draft_desc = str(draft.get("description") or "").strip()
            if draft_desc and not looks_gibberish(draft_desc):
                description = draft_desc[:5000]
            if not skills and isinstance(draft.get("required_skills"), list):
                skills = [str(s).strip()[:60]
                          for s in draft["required_skills"]
                          if str(s).strip()][:15]
        except Exception:
            pass  # AI unavailable: template below
    if not description:
        description = (
            f"We are hiring a {fields['title']} in {fields['city']}. "
            "The selected candidate will handle the day-to-day duties "
            f"of this {fields['job_type'].lower()} role, work "
            "responsibly with the team, and communicate politely with "
            "customers and colleagues. Students are welcome to apply.")
    if not skills:
        skills = list(_CATEGORY_SKILLS.get(fields["category"],
                                           _CATEGORY_SKILLS["General"]))
    return description, skills


def _post_proposal(db, user, message, history):
    ai = _ai_fields(message, user.role)
    fields = _post_fields(message, history, ai)
    missing = [name for name in ("title", "city") if not fields[name]]
    if missing:
        ask = ("What job title should I post, and in which city? "
               if len(missing) == 2 else
               f"Which {'city in Pakistan' if missing[0] == 'city' else 'job title'} "
               "should I use? ")
        return _reply(
            ask + "For example: post a job: Barista in Lahore, "
            "Rs 400/hr, evening shift. ShiftHub works in all cities "
            "in Pakistan, and I will show you the full post to "
            "confirm before anything is published.")
    if not fields["category"]:
        fields["category"] = ai_service._infer_category(fields["title"])
    if not fields["job_type"]:
        fields["job_type"] = "Part-time"
    pay_is_suggestion = not fields["pay"]
    if pay_is_suggestion:
        fields["pay"] = ai_service._suggest_pay(
            "", fields["category"], fields["title"])
    if fields["description"] and looks_gibberish(fields["description"]):
        return _reply(
            "That description looks like random letters, so I did not "
            "post anything. Please write a real description, or leave "
            "it out and I will draft one for you to confirm.")
    description, skills = _draft_description_skills(fields)
    # Reuse the exact job-create validation: schema allowlists,
    # pay/shift normalization, title/address gibberish, deadline
    # window, then the full all-Pakistan city check (list + AI).
    try:
        data = JobCreate(
            title=fields["title"], description=description,
            category=fields["category"], city=fields["city"],
            address=fields["address"], pay=fields["pay"],
            job_type=fields["job_type"], required_skills=skills,
            shift=fields["shift"],
            deadline=fields["deadline"] or None)
        canonical_city = validate_city(data.city)
    except ValidationError as e:
        first = e.errors()[0] if e.errors() else {}
        msg = str(first.get("msg") or "Please check the job details.")
        return _reply("I did not post anything: "
                      + msg.replace("Value error, ", "")
                      + " Please correct it and ask me again.")
    except ValueError as e:
        return _reply(f"I did not post anything: {e} "
                      "Please correct it and ask me again.")
    payload = data.model_dump(mode="json")
    payload["city"] = canonical_city
    payload.pop("client_request_id", None)
    pay_label = payload["pay"] + (" (suggested pay — confirm only if "
                                  "this rate is right)" if pay_is_suggestion
                                  else "")
    # Summary must carry every material field (address, deadline,
    # skills, description): a text 'yes' confirms from this text
    # alone, and the details card truncates long values.
    _desc = (payload.get("description") or "").strip()
    _desc_note = (f' Description: "{_desc[:300]}'
                  + ("…" if len(_desc) > 300 else "") + '"'
                  if _desc else "")
    summary = (f"Post job: {payload['title']} in {canonical_city}, "
               f"{pay_label}, {payload['job_type']}, "
               f"{payload['category']} category"
               + (f", shift {payload['shift']}" if payload["shift"] else "")
               + (f", address {payload['address']}"
                  if payload.get("address") else "")
               + (f", deadline {payload['deadline']}"
                  if payload.get("deadline") else "")
               + (f", skills: {', '.join(payload['required_skills'])}"
                  if payload.get("required_skills") else "")
               + "." + _desc_note
               + " It will go to admin approval before students see it.")
    details = {**payload, "pay_is_suggestion": pay_is_suggestion,
               "moderation_status": "pending"}
    proposal = _create_proposal(db, user, "post_job", payload,
                                summary, details)
    return _reply(
        summary + " Tap Confirm to submit it for admin approval, or "
        "Cancel. This expires in 10 minutes.", proposal)


# ---------------------------------------------------------------------------
# Chat entry point
# ---------------------------------------------------------------------------

# Confirm variants users actually type after a proposal/draft:
# "yes post", "haan post krdo", "yes publish", "confirm krdo",
# "theek hai post kar do". Plain yes/confirm/haan keep working.
_CONFIRM_RE = re.compile(
    r"^(yes|yeah|yep|haan|han|ji|jee|ok|okay|theek hai|thik hai|"
    r"bilkul|sure)?\s*"
    r"(post|publish|confirm|apply|submit)?\s*"
    r"(kar do|kardo|krdo|kar dein|kar den|karna hai)?$",
    re.IGNORECASE)


def _is_confirm(text: str) -> bool:
    low = " ".join(str(text or "").lower().split()).strip(" .!،")
    if not low:
        return False
    m = _CONFIRM_RE.fullmatch(low)
    if not m:
        return False
    # Must contain a confirm word or an explicit confirm/post verb;
    # a bare "post" is a new intent, not a confirmation. Weak
    # acknowledgements alone ("ok", "ji", "theek hai") must never
    # execute a pending proposal — only with a post/apply verb.
    if m.group(2) == "confirm":
        return True
    if m.group(2) and (m.group(1) or m.group(3)):
        return True
    if m.group(3) and m.group(1):
        return True
    return m.group(1) in ("yes", "haan", "han") and not m.group(2)


def _is_strong_confirm(text: str) -> bool:
    """Confirm with an actual yes/confirm word ("yes post",
    "confirm krdo"). Weak forms ("apply krdo", "post krdo") are new
    intents when no proposal is pending, confirmations only when
    one is."""
    low = " ".join(str(text or "").lower().split()).strip(" .!،")
    m = _CONFIRM_RE.fullmatch(low)
    return bool(m and (m.group(1) or m.group(2) == "confirm"))


def _history_context(history) -> Optional[str]:
    """Multi-turn continuation: what flow was the recent conversation
    in? 'post_job' when the user asked to post or the assistant asked
    for title/city (or showed a draft); 'apply_job' when the user
    asked to apply or the assistant asked which job. History only
    selects the flow — fields still come from the user's own turns,
    role/validation/confirm all still apply, so a fabricated history
    cannot execute anything."""
    recent = list(history or [])[-6:]
    for turn in reversed(recent):
        content = str(turn.get("content") or "")
        low = content.lower()
        if turn.get("role") == "user":
            intent = detect_intent(content, "")
            if intent:
                return intent
            if _kv_pairs(content).get("title"):
                return "post_job"
        else:
            if ("what job title should i post" in low
                    or "which city" in low and "post" in low
                    or "draft for your job post" in low
                    or "shall i publish" in low
                    or "post a job:" in low):
                return "post_job"
            if ("which job should i apply" in low
                    or "which one should i apply" in low
                    or "more than one matching job" in low):
                return "apply_job"
    return None


def _looks_like_details(text: str, context: str) -> bool:
    """Current message carries the details the assistant asked for
    (labeled fields or freeform), rather than a new question."""
    if _QUESTION_RE.search(text):
        return False
    kv = _kv_pairs(text)
    if context == "post_job":
        if kv.get("title") or kv.get("city") or kv.get("pay"):
            return True
        if _known_city(text) and (_PAY_RE.search(text)
                                  or _parse_shift(text, kv)):
            return True
        # Short freeform answer to "title and city?" e.g.
        # "Math Teacher, Quetta" / "Barista Lahore" / title only
        # "Math Teacher" / city only "Quetta".
        if text.lower().strip(" .!") in (
                "thanks", "thank you", "shukriya", "ok", "no",
                "cancel", "yes", "haan"):
            return False
        return len(text.split()) <= 8 and "?" not in text
    if context == "apply_job":
        if text.lower().strip(" .!") in (
                "thanks", "thank you", "shukriya", "ok", "no",
                "cancel", "yes", "haan"):
            return False
        if re.search(r"#\s*\d+", text) or kv.get("title"):
            return True
        return len(text.split()) <= 8 and "?" not in text
    return False


def handle_chat_action(db: Session, user: Optional[User], message: str,
                       history) -> Optional[dict]:
    """Action handling for one chat message. Returns the chat response
    dict when the message is an action intent (or an exact text
    confirmation of a pending proposal), else None for normal Q&A.
    Suspended/deactivated tokens never reach here: the chat endpoint's
    optional_current_user dependency already 403s them."""
    text = " ".join(str(message or "").split())
    if user is not None and _is_confirm(text):
        latest = (db.query(PendingAiAction)
                  .filter(PendingAiAction.user_id == user.id,
                          PendingAiAction.status == "pending",
                          PendingAiAction.expires_at > datetime.utcnow())
                  .order_by(PendingAiAction.created_at.desc(),
                            PendingAiAction.id.desc())
                  .first())
        if latest is not None:
            check_rate_limit(f"ai-action-confirm:user:{user.id}", 10)
            result = confirm_action(db, user, latest.id)
            return {"reply": result["message"], "action_result": result}
        if text.lower().rstrip(".!") in _CONFIRM_WORDS:
            return None  # plain 'yes' with nothing pending: normal chat
        if not _is_strong_confirm(text):
            pass  # "apply krdo"/"post krdo": new intent, handled below
        else:
            # "yes post" but no proposal exists (e.g. an older draft was
            # only shown in chat): never claim it is done. Rebuild a real
            # proposal from the user's own earlier details when possible,
            # otherwise say honestly that nothing is pending.
            context = _history_context(history)
            if context and user.is_verified and (
                    (context == "post_job" and user.role == "employer")
                    or (context == "apply_job" and user.role == "student")):
                details = next(
                    (str(h.get("content") or "") for h in reversed(history or [])
                     if h.get("role") == "user"
                     and _looks_like_details(str(h.get("content") or ""),
                                             context)), "")
                if details:
                    proposal_reply = (
                        _post_proposal(db, user, details, history)
                        if context == "post_job"
                        else _apply_proposal(db, user, details, history))
                    if "action_proposal" in proposal_reply:
                        proposal_reply["reply"] = (
                            "Nothing was posted/applied yet — here is the "
                            "real summary to confirm. "
                            + proposal_reply["reply"])
                    return proposal_reply
            return _reply(
                "Nothing is pending confirmation right now, so nothing "
                "was posted or applied. Employers: send 'post a job: "
                "<title> in <city>, Rs <pay>/hr, <shift> shift'. Students: "
                "send 'apply to the <title> job in <city>'. I will show a "
                "summary with Confirm/Cancel buttons.")

    intent = detect_intent(text, user.role if user is not None else "")
    if intent is None:
        # Multi-turn continuation: "post a job" -> assistant asks
        # title/city -> user sends details (labeled or freeform).
        # The details message alone has no post verb, so without this
        # it fell to the Q&A LLM, which hallucinated a draft and then
        # "successfully posted" (live transcript bug).
        context = _history_context(history)
        if context and _looks_like_details(text, context):
            intent = context
        else:
            return None
    if user is None:
        return _reply(
            "Please log in first — I can only "
            + ("apply to a job for you" if intent == "apply_job"
               else "post a job for you")
            + " from your ShiftHub account. Log in and ask me again.")
    if user.role == "admin":
        return _reply(
            "Admin accounts cannot apply or post jobs through the "
            "assistant. Please use the admin panel instead.")
    if intent == "apply_job" and user.role != "student":
        return _reply(
            "Only student accounts can apply to jobs. Employers can "
            "ask me to post a job instead.")
    if intent == "post_job" and user.role != "employer":
        return _reply(
            "Only employer accounts can post jobs. Students can ask "
            "me to apply to a job instead.")
    if not user.is_verified:
        return _reply(
            "Please verify your email first, then ask me again — "
            "ShiftHub requires a verified email before "
            + ("applying to jobs." if intent == "apply_job"
               else "posting a job."))
    if intent == "apply_job":
        return _apply_proposal(db, user, text, history)
    return _post_proposal(db, user, text, history)


# ---------------------------------------------------------------------------
# Confirm / cancel
# ---------------------------------------------------------------------------

def _claim(db: Session, user: User, action_id: str, new_status: str):
    """Atomically consume a pending action (single-use). Raises 404
    when the id is unknown or belongs to another user, 410 when it
    expired or was already consumed/cancelled."""
    now = datetime.utcnow()
    claimed = db.execute(
        update(PendingAiAction)
        .where(PendingAiAction.id == action_id,
               PendingAiAction.user_id == user.id,
               PendingAiAction.status == "pending",
               PendingAiAction.expires_at > now)
        .values(status=new_status))
    if claimed.rowcount == 1:
        db.commit()
        return db.get(PendingAiAction, action_id)
    db.rollback()
    row = (db.query(PendingAiAction)
           .filter(PendingAiAction.id == action_id,
                   PendingAiAction.user_id == user.id).first())
    if row is None:
        raise HTTPException(404, "Action not found")
    if row.status == "pending":
        raise HTTPException(
            410, "This action expired. Ask the assistant again to "
                 "create a new one.")
    raise HTTPException(410, "This action was already used or cancelled.")


def confirm_action(db: Session, user: User, action_id: str) -> dict:
    """Consume + execute a pending action by reusing the real apply /
    job-create endpoint functions (all UI rules re-checked at confirm
    time). Business failures return {ok: False, message} — the action
    is still consumed, so it can never execute twice."""
    row = _claim(db, user, action_id, "consumed")
    payload = row.payload or {}
    fresh = db.get(User, user.id) or user
    try:
        if row.type == "apply_job":
            if fresh.role != "student":
                return {"ok": False, "type": row.type,
                        "message": "Only student accounts can apply to jobs."}
            from ..routers.applications import apply as apply_endpoint
            result = apply_endpoint(
                int(payload["job_id"]),
                ApplicationCreate(cover_note=payload.get("cover_note") or ""),
                user=fresh, db=db)
            return {"ok": True, "type": row.type,
                    "message": (f"Application submitted successfully for "
                                f"job #{result.job_id} '{result.job_title}' "
                                f"in {result.job_city} "
                                f"(status: {result.status}). The employer "
                                "will review it — you can track it in your "
                                "student Dashboard under Applications."),
                    "application_id": result.id, "job_id": result.job_id,
                    "status": result.status}
        if row.type == "post_job":
            if fresh.role != "employer":
                return {"ok": False, "type": row.type,
                        "message": "Only employer accounts can post jobs."}
            from ..routers.jobs import create_job as create_job_endpoint
            data = JobCreate(**payload,
                             client_request_id=f"ai-action-{row.id}"[:64])
            result = create_job_endpoint(data, user=fresh, db=db)
            return {"ok": True, "type": row.type,
                    "message": (f"Job #{result.id} '{result.title}' in "
                                f"{result.city} submitted successfully — "
                                "it is now PENDING admin approval, so it "
                                "is NOT visible on the Jobs page yet. You "
                                "can see it in your Employer Dashboard "
                                "with a Pending badge; students will see "
                                "it on the Jobs page once an admin "
                                "approves it."),
                    "job_id": result.id,
                    "moderation_status": result.moderation_status,
                    "status": result.moderation_status}
        return {"ok": False, "type": row.type,
                "message": "Unknown action type."}
    except HTTPException as e:
        db.rollback()
        detail = e.detail
        if isinstance(detail, list):  # validation-style detail
            detail = "; ".join(
                str(d.get("msg") or d) if isinstance(d, dict) else str(d)
                for d in detail)
        out = {"ok": False, "type": row.type, "message": str(detail)}
        if row.type == "apply_job" and payload.get("job_id"):
            out["job_id"] = payload["job_id"]
            existing = (db.query(Application)
                        .filter(Application.job_id == payload["job_id"],
                                Application.student_id == fresh.id).first())
            if existing is not None:
                out["application_id"] = existing.id
                out["status"] = existing.status
        return out
    except Exception as e:  # never 500 the confirm button
        db.rollback()
        print(f"⚠️ AI action confirm failed: {type(e).__name__}: {e}")
        return {"ok": False, "type": row.type,
                "message": "Something went wrong and the action was "
                           "not completed. Please try again."}


def cancel_action(db: Session, user: User, action_id: str) -> dict:
    row = _claim(db, user, action_id, "cancelled")
    return {"ok": True, "type": row.type,
            "message": "Cancelled — nothing was submitted."}
