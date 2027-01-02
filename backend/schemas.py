import json
import re
from datetime import date, datetime, timedelta
from typing import Dict, List, Optional
from pydantic import BaseModel, EmailStr, Field, field_validator, model_validator

from .cities import validate_address, validate_city_fast, validate_title
from .models import pkt_today
from .shift import normalize_shift, shift_error


def _city_optional(v):
    """Fast schema check only: listed/gibberish handled here; a plausible
    unknown city passes through and the endpoint runs the full AI-backed
    validate_city() in a threadpool (never block the event loop)."""
    if v is None or (isinstance(v, str) and not v.strip()):
        return v
    return validate_city_fast(v)


def _city_required(v):
    return validate_city_fast(v)


def _address_checked(v):
    return validate_address(v or "")


def _shift_checked(v):
    # >16h / equal-times explicit ranges are a clear 422, never a
    # silently mangled shift (picker blocks them too).
    err = shift_error(v or "")
    if err:
        raise ValueError(err)
    return normalize_shift(v or "")


JOB_CATEGORIES = ["General", "Cafe", "Restaurant", "Retail", "Tutoring",
                  "Delivery", "Office", "Events"]
JOB_TYPES = ["Part-time", "Full-time", "Internship", "Gig"]
# Shift is typed by hand ("5-9 PM"); normalize_shift() stores it
# canonically ("Evening (5–9 PM)") on create/edit/draft. These are
# the allowlisted filter buckets for GET /api/jobs?shift=; the
# filter also infers the period from legacy stored times, so an old
# "5-9 PM" row still matches Evening.
JOB_SHIFTS = ["Morning", "Afternoon", "Evening", "Night", "Flexible", "Weekend"]
JOB_SORTS = ["newest", "oldest", "pay_high", "pay_low"]

# Email notification preferences: NULL/missing keys mean ON.
DEFAULT_EMAIL_PREFS = {"application_updates": True, "interview": True,
                       "announcements": True}


def normalize_email_prefs(v) -> Dict[str, bool]:
    """Merge stored prefs (dict, JSON string, or NULL) over the
    defaults. Unknown keys are dropped; only real booleans (or the
    strings 'true'/'false') override a default."""
    out = dict(DEFAULT_EMAIL_PREFS)
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except (ValueError, TypeError):
            v = None
    if isinstance(v, dict):
        for key in out:
            val = v.get(key)
            if isinstance(val, bool):
                out[key] = val
            elif isinstance(val, str) and val.strip().lower() in ("true", "false"):
                out[key] = val.strip().lower() == "true"
    return out


def _deadline_checked(v):
    """Optional application deadline: a date (ISO 'YYYY-MM-DD' string
    from the frontend) from today (Asia/Karachi) to 90 days ahead.
    None/'' = no deadline (on edit, explicit null clears it). The
    endpoint re-checks the same window."""
    if v is None or (isinstance(v, str) and not v.strip()):
        return None
    if isinstance(v, datetime):
        v = v.date()
    elif isinstance(v, str):
        # Strict: trailing junk ("2026-01-31xyz", a time part, ...) is
        # rejected instead of silently truncated to the first 10 chars.
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v.strip()):
            raise ValueError("Deadline must be a date like 2026-01-31")
        try:
            v = date.fromisoformat(v.strip())
        except ValueError:
            raise ValueError("Deadline must be a date like 2026-01-31")
    if not isinstance(v, date):
        raise ValueError("Deadline must be a date like 2026-01-31")
    today = pkt_today()
    if v < today:
        raise ValueError("Deadline cannot be in the past")
    if v > today + timedelta(days=90):
        raise ValueError("Deadline can be at most 90 days from today")
    return v


def _category_checked(v):
    if v is None or (isinstance(v, str) and not v.strip()):
        return "General"
    for c in JOB_CATEGORIES:
        if c.lower() == str(v).strip().lower():
            return c
    raise ValueError(f"Category must be one of: {', '.join(JOB_CATEGORIES)}")


def _job_type_checked(v):
    if v is None or (isinstance(v, str) and not v.strip()):
        return "Part-time"
    for t in JOB_TYPES:
        if t.lower() == str(v).strip().lower():
            return t
    raise ValueError(f"Job type must be one of: {', '.join(JOB_TYPES)}")


_PAY_RE = re.compile(
    r"^(negotiable|"
    r"(rs\.?|pkr)?\s*\d[\d,]*\s*(-\s*(rs\.?|pkr)?\s*\d[\d,]*)?\s*"
    r"(/\s*(hr|hour|day|week|month)|per\s+(hour|day|week|month))?)$",
    re.IGNORECASE,
)


def _pay_checked(v):
    if v is None or (isinstance(v, str) and not v.strip()):
        return ""
    v = " ".join(str(v).strip().split())
    if not _PAY_RE.match(v):
        raise ValueError("Pay must look like 'Rs 300/hr', 'Rs 1500/day', "
                         "'Rs 40000/month' or 'Negotiable'")
    if v.lower() != "negotiable":
        amounts = [int(a.replace(",", "")) for a in re.findall(r"\d[\d,]*", v)]
        low = v.lower()
        if "/hr" in low or "per hour" in low or "hour" in low:
            maximum = 10000
        elif "/day" in low or "per day" in low:
            maximum = 50000
        elif "/week" in low or "per week" in low:
            maximum = 100000
        else:  # /month or unitless
            maximum = 200000
        if (not amounts or any(a < 50 or a > maximum for a in amounts)
                or (len(amounts) == 2 and amounts[0] > amounts[1])):
            raise ValueError(
                "Pay amount looks unrealistic — enter a real amount like "
                "'Rs 300/hr' or 'Rs 40000/month'")
    return v


def _non_empty(v):
    if isinstance(v, str):
        v = v.strip()
        if not v:
            raise ValueError("must not be empty")
    return v


def _clean_skills(v):
    if v is None:
        return v
    if isinstance(v, str):
        v = [s.strip() for s in v.split(",")]
    out = []
    for item in list(v)[:100]:  # cap input list before processing
        if isinstance(item, str) and item[:200].strip():
            out.append(item[:200].strip()[:60])
    return out[:30]

def _none_to_str(v):
    """Legacy DB rows may hold NULL in string columns; Out schemas must
    coerce None -> '' instead of 500-ing the whole response."""
    return "" if v is None else v


def _none_to_bool(v):
    return False if v is None else v


def _none_to_float(v):
    return 0.0 if v is None else v


def _none_to_int(v):
    return 0 if v is None else v


_EPOCH = datetime(1970, 1, 1)


def _none_to_dt(v):
    """Legacy NULL created_at must not 500 Out schemas."""
    return _EPOCH if v is None else v


class UserRegister(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8)
    full_name: str = Field(min_length=1, max_length=120)
    role: str = "student"
    city: str = Field(min_length=1, max_length=80)
    company_name: Optional[str] = Field(default="", max_length=120)

    _check_name = field_validator("full_name")(_non_empty)
    _check_city = field_validator("city")(_city_required)

class UserLogin(BaseModel):
    email: EmailStr
    password: str

class UserOut(BaseModel):
    id: int
    email: str
    full_name: str
    role: str
    city: str
    phone: str
    bio: str
    skills: List[str] = []
    education: str
    experience: str
    company_name: str
    is_verified: bool
    verification_status: str = "unverified"
    is_suspended: bool = False
    suspension_reason: str = ""
    suspended_at: Optional[datetime] = None
    is_deactivated: bool = False
    # True only for the env-seeded primary admin (may demote other
    # admins). Self-only payload, like pending_email below.
    is_primary_admin: bool = False
    # Self-only payload (UserOut is never used for other users): the
    # address an email change is waiting on, "" when none is pending.
    pending_email: str = ""
    has_resume: bool = False
    # Avatar storage path is never exposed; only whether one exists.
    has_avatar: bool = False
    email_prefs: Dict[str, bool] = Field(default_factory=lambda: dict(DEFAULT_EMAIL_PREFS))
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    @field_validator("skills", mode="before")
    @classmethod
    def _skills_tolerant(cls, v):
        return _clean_skills(v) or []

    _str_fields = field_validator(
        "email", "full_name", "role", "city", "phone", "bio", "education",
        "experience", "company_name", "suspension_reason", "pending_email",
        mode="before",
    )(_none_to_str)
    _vstatus = field_validator("verification_status", mode="before")(
        lambda v: "unverified" if v is None else v)
    _bool_fields = field_validator("is_verified", "is_suspended",
                                   "is_deactivated", "is_primary_admin",
                                   mode="before")(_none_to_bool)
    _prefs = field_validator("email_prefs", mode="before")(
        lambda v: normalize_email_prefs(v))
    _avatar = field_validator("has_avatar", mode="before")(_none_to_bool)

    class Config:
        from_attributes = True

class UserUpdate(BaseModel):
    full_name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    city: Optional[str] = Field(default=None, max_length=80)
    phone: Optional[str] = Field(default=None, max_length=30)
    bio: Optional[str] = Field(default=None, max_length=2000)
    skills: Optional[List[str]] = Field(default=None, max_length=100)
    education: Optional[str] = Field(default=None, max_length=255)
    experience: Optional[str] = Field(default=None, max_length=255)
    company_name: Optional[str] = Field(default=None, max_length=120)

    _check_name = field_validator("full_name")(_non_empty)
    _check_skills = field_validator("skills")(_clean_skills)
    _check_city = field_validator("city")(_city_optional)

class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserOut

class JobCreate(BaseModel):
    title: str = Field(min_length=1, max_length=150)
    description: str = Field(min_length=1, max_length=10000)
    category: Optional[str] = Field(default="General", max_length=60)
    city: str = Field(min_length=1, max_length=80)
    address: Optional[str] = Field(default="", max_length=200)
    pay: Optional[str] = Field(default="", max_length=60)
    job_type: Optional[str] = Field(default="Part-time", max_length=40)
    required_skills: Optional[List[str]] = Field(default=[], max_length=100)
    shift: Optional[str] = Field(default="", max_length=60)
    deadline: Optional[date] = None
    # Idempotency key sent by the frontend so a double-click/retry of the
    # same submission returns the same job instead of creating a copy.
    client_request_id: Optional[str] = Field(default=None, max_length=64)

    _check_required = field_validator("description")(_non_empty)
    _check_title = field_validator("title")(validate_title)
    _check_city = field_validator("city")(_city_required)
    _check_address = field_validator("address")(_address_checked)
    _check_category = field_validator("category")(_category_checked)
    _check_job_type = field_validator("job_type")(_job_type_checked)
    _check_pay = field_validator("pay")(_pay_checked)
    _check_shift = field_validator("shift")(_shift_checked)
    _check_skills = field_validator("required_skills")(_clean_skills)
    _check_deadline = field_validator("deadline", mode="before")(_deadline_checked)

class JobUpdate(BaseModel):
    """Employer job edit: every field optional (partial update), provided
    fields get exactly the create-time validation."""
    title: Optional[str] = Field(default=None, min_length=1, max_length=150)
    description: Optional[str] = Field(default=None, min_length=1, max_length=10000)
    category: Optional[str] = Field(default=None, max_length=60)
    city: Optional[str] = Field(default=None, min_length=1, max_length=80)
    address: Optional[str] = Field(default=None, max_length=200)
    pay: Optional[str] = Field(default=None, max_length=60)
    job_type: Optional[str] = Field(default=None, max_length=40)
    required_skills: Optional[List[str]] = Field(default=None, max_length=100)
    shift: Optional[str] = Field(default=None, max_length=60)
    # Explicit null clears the deadline; omitting it leaves it unchanged
    # (the edit endpoint distinguishes the two via exclude_unset).
    deadline: Optional[date] = None
    client_request_id: Optional[str] = Field(default=None, max_length=64)

    _check_description = field_validator("description")(
        lambda v: v if v is None else _non_empty(v))
    _check_title = field_validator("title")(
        lambda v: v if v is None else validate_title(v))
    _check_city = field_validator("city")(
        lambda v: v if v is None else _city_required(v))
    _check_address = field_validator("address")(
        lambda v: v if v is None else _address_checked(v))
    _check_category = field_validator("category")(
        lambda v: v if v is None else _category_checked(v))
    _check_job_type = field_validator("job_type")(
        lambda v: v if v is None else _job_type_checked(v))
    _check_pay = field_validator("pay")(
        lambda v: v if v is None else _pay_checked(v))
    _check_shift = field_validator("shift")(
        lambda v: v if v is None else _shift_checked(v))
    _check_skills = field_validator("required_skills")(_clean_skills)
    _check_deadline = field_validator("deadline", mode="before")(_deadline_checked)


class JobDraftRequest(BaseModel):
    title: str = Field(min_length=1, max_length=150)
    pay: Optional[str] = Field(default="", max_length=60)
    city: Optional[str] = Field(default="", max_length=80)
    category: Optional[str] = Field(default="General", max_length=60)
    job_type: Optional[str] = Field(default="Part-time", max_length=40)
    shift: Optional[str] = Field(default="", max_length=60)
    address: Optional[str] = Field(default="", max_length=200)

    _check_title = field_validator("title")(validate_title)
    _check_city = field_validator("city")(_city_optional)
    _check_address = field_validator("address")(_address_checked)
    _check_category = field_validator("category")(_category_checked)
    _check_job_type = field_validator("job_type")(_job_type_checked)
    _check_pay = field_validator("pay")(_pay_checked)
    _check_shift = field_validator("shift")(_shift_checked)

class JobDraftResponse(BaseModel):
    """AI draft output, re-validated server-side: category/job_type
    must be allowlisted (anything else falls back, never leaks to the
    form), and every text field is length-capped by truncation so a
    runaway AI response cannot stuff the create form."""
    title: str = ""
    description: str = ""
    category: str = "General"
    city: str = ""
    address: str = ""
    pay: str = ""
    job_type: str = "Part-time"
    required_skills: List[str] = Field(default_factory=list)
    shift: str = ""

    @field_validator("title", "description", "city", "address", "pay",
                     mode="before")
    @classmethod
    def _cap_text(cls, v, info):
        caps = {"title": 150, "description": 5000, "city": 80,
                "address": 200, "pay": 60}
        return str(v or "").strip()[:caps[info.field_name]]

    @field_validator("category", mode="before")
    @classmethod
    def _category_allowlist(cls, v):
        for c in JOB_CATEGORIES:
            if c.lower() == str(v or "").strip().lower():
                return c
        return "General"

    @field_validator("job_type", mode="before")
    @classmethod
    def _job_type_allowlist(cls, v):
        for t in JOB_TYPES:
            if t.lower() == str(v or "").strip().lower():
                return t
        return "Part-time"

    @field_validator("required_skills", mode="before")
    @classmethod
    def _skills_capped(cls, v):
        return (_clean_skills(v) or [])[:15]

    @field_validator("shift", mode="before")
    @classmethod
    def _shift_safe(cls, v):
        # A draft must never 500/422 the form: an invalid AI shift
        # becomes empty for the employer to pick again.
        if shift_error(v or ""):
            return ""
        return normalize_shift(v or "")

class JobOut(BaseModel):
    id: int
    title: str
    description: str
    category: str
    city: str
    address: str
    pay: str
    job_type: str
    required_skills: List[str] = []
    shift: str
    is_active: bool
    moderation_status: str = "approved"
    rejection_reason: str = ""
    deadline: Optional[date] = None
    is_expired: bool = False
    employer_has_avatar: bool = False
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    employer_id: int
    employer_name: Optional[str] = None
    company_name: Optional[str] = None
    employer_verification_status: Optional[str] = "unverified"
    match_reason: Optional[str] = None # <--- NEW: Stores the AI reasoning
    # True only for a signed-in student who saved this job.
    is_saved: bool = False
    # Set on the saved-jobs list: when the student saved it.
    saved_at: Optional[datetime] = None
    # Public availability (approved + active + unexpired + employer
    # not suspended/deactivated). On the saved-jobs list an
    # unavailable job keeps title/state only; description/address/
    # pay/shift/skills are blanked server-side.
    is_available: bool = True
    unavailable_reason: str = ""
    # applications received (own/admin lists) and detail-page views.
    applicant_count: Optional[int] = None
    views_count: int = 0

    @field_validator("required_skills", mode="before")
    @classmethod
    def _skills_tolerant(cls, v):
        return _clean_skills(v) or []

    _str_fields = field_validator(
        "title", "description", "category", "city", "address", "pay",
        "job_type", "shift", "rejection_reason", mode="before",
    )(_none_to_str)
    _mod_status = field_validator("moderation_status", mode="before")(
        lambda v: "approved" if not v else v)
    _active = field_validator("is_active", mode="before")(
        lambda v: True if v is None else v)
    _expired = field_validator("is_expired", "employer_has_avatar",
                               mode="before")(_none_to_bool)
    _avail = field_validator("is_available", mode="before")(
        lambda v: True if v is None else v)
    _views = field_validator("views_count", mode="before")(_none_to_int)
    _unavail = field_validator("unavailable_reason", mode="before")(_none_to_str)
    _deadline = field_validator("deadline", mode="before")(
        lambda v: None if v == "" else v)

    class Config:
        from_attributes = True


class EmployerProfileOut(BaseModel):
    """Public employer profile (GET /api/employers/{id}). Deliberately
    NO email/phone — only what a student needs to judge the employer."""
    id: int
    company_name: str = ""
    full_name: str = ""
    city: str = ""
    bio: str = ""
    verification_status: str = "unverified"
    member_since: datetime
    _member_since = field_validator("member_since", mode="before")(_none_to_dt)
    has_avatar: bool = False
    jobs: List[JobOut] = []
    jobs_total: int = 0
    jobs_has_more: bool = False

    _str_fields = field_validator(
        "company_name", "full_name", "city", "bio", mode="before")(_none_to_str)
    _vstatus = field_validator("verification_status", mode="before")(
        lambda v: "unverified" if v is None else v)
    _avatar = field_validator("has_avatar", mode="before")(_none_to_bool)


class SavedJobsOut(BaseModel):
    count: int
    total: int = 0  # alias of count for generic pagination clients
    jobs: List[JobOut] = []
    has_more: bool = False


class ApplicationCreate(BaseModel):
    # Cover-note cap applies to apply AND the cover-note PATCH (same
    # schema): 2000 chars, stored stripped, null becomes "".
    cover_note: Optional[str] = Field(default="", max_length=2000)

    @field_validator("cover_note", mode="before")
    @classmethod
    def _cover_note_clean(cls, v):
        return "" if v is None else str(v).strip()

class ApplicationTimelineItem(BaseModel):
    event: str
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    note: Optional[str] = None

    _event = field_validator("event", mode="before")(_none_to_str)

    class Config:
        from_attributes = True


class ApplicationOut(BaseModel):
    id: int
    job_id: int
    student_id: int
    cover_note: str
    status: str
    match_score: float
    interview_at: Optional[datetime] = None
    interview_note: Optional[str] = None
    # Where the interview happens (room / meeting link). Stored in an
    # interview_location column when one exists, else encoded as a
    # "Location: ..." first line of interview_note (split back out
    # here, so the API shape is the same either way).
    interview_location: str = ""
    # Student's answer to the current interview, derived from the
    # latest timeline event (no column needed):
    # accepted / declined / reschedule_requested / None (no answer).
    interview_response: Optional[str] = None
    interview_response_note: Optional[str] = None
    timeline: List[ApplicationTimelineItem] = []
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    
    job_title: Optional[str] = None
    job_city: Optional[str] = None
    job_pay: Optional[str] = None
    employer_id: Optional[int] = None
    employer_name: Optional[str] = None
    company_name: Optional[str] = None
    # True when either party has blocked the other (chat header state).
    # blocked_by_me/them are relative to the VIEWER of this payload:
    # only blocked_by_me can be undone by the viewer's Unblock button.
    is_blocked: bool = False
    blocked_by_me: bool = False
    blocked_by_them: bool = False
    # Counterparty deactivation (identity redacted in payloads for
    # the other party; history itself stays readable).
    employer_deactivated: bool = False
    student_deactivated: bool = False

    student_name: Optional[str] = None
    student_has_avatar: bool = False
    student_email: Optional[str] = None
    student_city: Optional[str] = None
    student_phone: Optional[str] = None
    student_bio: Optional[str] = None
    student_skills: Optional[List[str]] = None
    student_education: Optional[str] = None
    student_experience: Optional[str] = None
    student_has_resume: bool = False
    student_verification_status: Optional[str] = "unverified"

    _str_fields = field_validator("cover_note", "status",
                                  "interview_location", mode="before")(_none_to_str)
    _float_fields = field_validator("match_score", mode="before")(_none_to_float)
    _timeline = field_validator("timeline", mode="before")(
        lambda v: [] if v is None else v)

    class Config:
        from_attributes = True

class ChatHistoryItem(BaseModel):
    role: str = Field(default="user", max_length=20)
    content: str = Field(default="", max_length=1000)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=1000)
    history: Optional[List[ChatHistoryItem]] = Field(default=[], max_length=10)

    _check_message = field_validator("message")(_non_empty)


class AiActionProposal(BaseModel):
    """Optional `action_proposal` on the AI chat response: an action
    the assistant can take only after the user confirms it via
    POST /api/ai/actions/{id}/confirm (or cancels it). `details`
    carries the display fields for the confirmation card."""
    id: str
    type: str  # 'apply_job' | 'post_job'
    summary: str
    details: Dict = Field(default_factory=dict)
    expires_at: datetime


class AiChatResponse(BaseModel):
    reply: str
    action_proposal: Optional[AiActionProposal] = None
    # Set only when the chat message itself confirmed a pending
    # action (exact 'yes'/'confirm'/'haan'): {ok, message, ...ids}.
    action_result: Optional[Dict] = None


class AiActionResult(BaseModel):
    """Confirm/cancel response: {ok, message, ...result ids/status}.
    Extra result fields (application_id/job_id/status/...) ride along."""
    ok: bool
    message: str

    class Config:
        extra = "allow"


class ChangePassword(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=200)

class ChangeEmailRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_email: EmailStr


class ConfirmEmailChange(BaseModel):
    token: str = Field(min_length=1, max_length=200)


class DeleteAccountRequest(BaseModel):
    password: str = Field(min_length=1, max_length=200)


class AdminDeleteUserRequest(BaseModel):
    reason: Optional[str] = Field(default="", max_length=500)

    @field_validator("reason", mode="before")
    @classmethod
    def _reason_stripped(cls, v):
        return (v or "").strip() if isinstance(v, str) or v is None else v


class ContactReplyRequest(BaseModel):
    reply_text: str = Field(min_length=1, max_length=2000)

    @field_validator("reply_text")
    @classmethod
    def _reply_not_blank(cls, v):
        v = (v or "").strip()
        if not v:
            raise ValueError("Reply must not be empty")
        return v


class ForgotPassword(BaseModel):
    email: EmailStr

class ResetPassword(BaseModel):
    token: str
    new_password: str = Field(min_length=8)

class MessageCreate(BaseModel):
    content: str = Field(min_length=1, max_length=2000)

    _check_content = field_validator("content")(_non_empty)

class MessageOut(BaseModel):
    id: int
    application_id: int
    sender_id: int
    content: str
    is_read: bool
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    sender_name: Optional[str] = None
    # Soft-deleted by its sender: content is "Message deleted".
    is_deleted: bool = False

    _str_fields = field_validator("content", mode="before")(_none_to_str)
    _deleted = field_validator("is_deleted", mode="before")(_none_to_bool)
    _bool_fields = field_validator("is_read", mode="before")(_none_to_bool)

    class Config:
        from_attributes = True

class MessagesPage(BaseModel):
    """GET /api/messages/application/{id}: the LATEST page, ascending.
    Pass ?before_id=<oldest_id> for the next older page while
    has_more is true. Block fields are relative to the viewer:
    blocked_by_me = viewer blocked the counterparty (Unblock can
    clear it); blocked_by_them = counterparty blocked the viewer
    (Unblock cannot clear it). is_blocked = either."""
    messages: List[MessageOut] = []
    has_more: bool = False
    oldest_id: Optional[int] = None
    next_before_id: Optional[int] = None
    is_blocked: bool = False
    blocked_by_me: bool = False
    blocked_by_them: bool = False
    other_user_id: Optional[int] = None
    other_name: Optional[str] = None
    other_deactivated: bool = False


class NotificationOut(BaseModel):
    id: int
    application_id: Optional[int] = None
    type: Optional[str] = "info"
    title: str
    content: str
    is_read: bool
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    _str_fields = field_validator("title", "content", mode="before")(_none_to_str)
    _bool_fields = field_validator("is_read", mode="before")(_none_to_bool)
    _type = field_validator("type", mode="before")(
        lambda v: "info" if not v else v)

    class Config:
        from_attributes = True


# ---------------------------------------------------------------------------
# Verification system + Admin panel
# ---------------------------------------------------------------------------

class VerificationFileOut(BaseModel):
    id: int
    kind: str
    original_name: str
    content_type: str
    size_bytes: int
    original_size_bytes: int
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    _str_fields = field_validator(
        "kind", "original_name", "content_type", mode="before")(_none_to_str)
    _int_fields = field_validator(
        "size_bytes", "original_size_bytes", mode="before")(_none_to_int)

    class Config:
        from_attributes = True

class VerificationRequestOut(BaseModel):
    id: int
    user_id: int
    role: str
    organization: str
    business_type: str
    address: str
    registration_number: str
    document_type: str
    note: str
    status: str
    rejection_reason: str
    reviewed_by: Optional[int] = None
    reviewed_at: Optional[datetime] = None
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    files: List[VerificationFileOut] = []
    # Enriched for the admin queue
    user_name: Optional[str] = None
    user_email: Optional[str] = None
    user_city: Optional[str] = None
    user_phone: Optional[str] = None
    status_note: str = ""

    _str_fields = field_validator(
        "role", "organization", "business_type", "address",
        "registration_number", "document_type", "note", "status",
        "rejection_reason", mode="before",
    )(_none_to_str)

    class Config:
        from_attributes = True

class VerificationStatusOut(BaseModel):
    verification_status: str
    latest_request: Optional[VerificationRequestOut] = None

    _vstatus = field_validator("verification_status", mode="before")(
        lambda v: "unverified" if v is None else v)

class AdminRejectRequest(BaseModel):
    reason: str = Field(max_length=1000)

    @field_validator("reason")
    @classmethod
    def _reason_not_blank(cls, v):
        v = (v or "").strip()
        if len(v) < 3:
            raise ValueError("A rejection reason of at least 3 characters is required")
        return v

class AdminSuspendRequest(BaseModel):
    suspended: bool
    # Admin-written reason shown to the user (email + login). Required
    # when suspending so the user always knows why; ignored on reactivate.
    reason: Optional[str] = Field(default="", max_length=500)

    @field_validator("reason", mode="before")
    @classmethod
    def _reason_stripped(cls, v):
        return (v or "").strip() if isinstance(v, str) or v is None else v

    @model_validator(mode="after")
    def _reason_required_to_suspend(self):
        if self.suspended and len((self.reason or "").strip()) < 5:
            raise ValueError(
                "A suspension reason of at least 5 characters is required "
                "— it is emailed to the user")
        return self

class AdminVerificationOverride(BaseModel):
    status: str  # verified / unverified

class AdminUserOut(BaseModel):
    id: int
    email: str
    full_name: str
    role: str
    city: str
    phone: str
    company_name: str
    is_verified: bool
    verification_status: str = "unverified"
    is_suspended: bool = False
    suspension_reason: str = ""
    suspended_at: Optional[datetime] = None
    is_deactivated: bool = False
    is_primary_admin: bool = False
    # Login lockout state for the LOCKED badge: is_locked is True only
    # while locked_until is in the future (set by the admin router;
    # the model column is lockout_until).
    is_locked: bool = False
    locked_until: Optional[datetime] = None
    has_avatar: bool = False
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)
    jobs_count: int = 0
    applications_count: int = 0

    _str_fields = field_validator(
        "email", "full_name", "role", "city", "phone", "company_name",
        "suspension_reason",
        mode="before",
    )(_none_to_str)
    _vstatus = field_validator("verification_status", mode="before")(
        lambda v: "unverified" if v is None else v)
    _bool_fields = field_validator("is_verified", "is_suspended",
                                   "is_deactivated", "has_avatar",
                                   "is_primary_admin", "is_locked",
                                   mode="before")(_none_to_bool)

    class Config:
        from_attributes = True

class AdminVerificationSummary(BaseModel):
    status: str = ""
    organization: str = ""
    document_type: str = ""
    submitted_at: Optional[datetime] = None
    note: str = ""

    _str_fields = field_validator("status", "organization", "document_type", mode="before")(_none_to_str)


class AdminUserDetailOut(AdminUserOut):
    """Complete profile for the admin View-profile modal. Deliberately
    has NO password_hash / verify_token / reset_token / resume_path —
    resume access goes through the guarded streaming endpoint and the
    payload only carries has_resume."""
    bio: str = ""
    skills: List[str] = []
    education: str = ""
    experience: str = ""
    email_verified: bool = False
    has_resume: bool = False
    jobs_pending: int = 0
    jobs_approved: int = 0
    jobs_rejected: int = 0
    latest_verification: Optional[AdminVerificationSummary] = None

    _detail_str = field_validator("bio", "education", "experience", mode="before")(_none_to_str)
    _skills = field_validator("skills", mode="before")(
        lambda v: _clean_skills(v) or [])


class AdminJobOut(JobOut):
    applicant_count: int = 0
    employer_email: Optional[str] = None
    # Content version the admin reviewed; echo it back on approve /
    # reject so an employer edit in between yields a 409, not a
    # blind publish of unreviewed content.
    moderation_version: int = 0

    _mod_version = field_validator("moderation_version", mode="before")(
        _none_to_int)


class AdminJobApproveRequest(BaseModel):
    expected_moderation_version: Optional[int] = Field(default=None, ge=0)


class AdminJobRejectRequest(BaseModel):
    reason: str = Field(max_length=1000)
    expected_moderation_version: Optional[int] = Field(default=None, ge=0)

    @field_validator("reason")
    @classmethod
    def _reason_stripped_length(cls, v):
        v = (v or "").strip()  # padding must not satisfy the minimum
        if len(v) < 3:
            raise ValueError("A rejection reason of at least 3 characters is required")
        return v

class AdminApplicationOut(BaseModel):
    id: int
    job_id: int
    job_title: Optional[str] = None
    student_id: int
    student_name: Optional[str] = None
    student_has_avatar: bool = False
    employer_name: Optional[str] = None
    status: str
    match_score: float
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    _str_fields = field_validator("status", mode="before")(_none_to_str)
    _float_fields = field_validator("match_score", mode="before")(_none_to_float)

    class Config:
        from_attributes = True

CONTACT_SUBJECTS = ["General", "Job problem", "Verification help",
                    "Report a job/employer", "Other"]

_KEYBOARD_MASH = ("qwerty", "asdfgh", "zxcvbn", "poiuy", "lkjhg")


def _contact_text_checked(v):
    """Light gibberish check for the contact form: must contain real
    letters and not be keyboard mash. Deliberately looser than the
    address check — a real message may repeat words ("very very")."""
    v = (v or "").strip()
    # Standalone word 'qwerty' is a real word (keyboard layout), not mash.
    checked = re.sub(r"(?i)\bqwerty\b", " ", v)
    letters = re.sub(r"[^\w]|[\d_]", "", checked, flags=re.UNICODE).lower()  # Urdu names ok
    if not letters or any(m in letters for m in _KEYBOARD_MASH):
        raise ValueError("Please enter real text — random letters are not accepted.")
    return v


def _contact_message_checked(v):
    v = _contact_text_checked(v)
    if len(v) < 10:  # padding spaces must not satisfy the minimum
        raise ValueError("Message must be at least 10 characters.")
    return v


class AppealCreate(BaseModel):
    message: str = Field(min_length=10, max_length=2000)

    _check_message = field_validator("message")(_contact_message_checked)


class ContactCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    email: EmailStr
    subject: str = Field(max_length=60)
    message: str = Field(min_length=10, max_length=2000)

    _check_name = field_validator("name")(_contact_text_checked)
    _check_message = field_validator("message")(_contact_message_checked)

    @field_validator("subject")
    @classmethod
    def _subject_allowlist(cls, v):
        for s in CONTACT_SUBJECTS:
            if s.lower() == str(v or "").strip().lower():
                return s
        raise ValueError(f"Subject must be one of: {', '.join(CONTACT_SUBJECTS)}")


class ContactMessageOut(BaseModel):
    id: int
    name: str
    email: str
    subject: str
    message: str
    user_id: Optional[int] = None
    is_read: bool = False
    # Latest admin reply (re-replying overwrites these).
    reply_text: str = ""
    replied_at: Optional[datetime] = None
    replied_by: Optional[int] = None
    # True when the claimed email does not belong to the logged-in sender,
    # or an anonymous sender claimed a registered user's email.
    email_mismatch: bool = False
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    _str_fields = field_validator(
        "name", "email", "subject", "message", "reply_text",
        mode="before")(_none_to_str)
    _bool_fields = field_validator("is_read", "email_mismatch",
                                   mode="before")(_none_to_bool)

    class Config:
        from_attributes = True


class AuditLogOut(BaseModel):
    id: int
    # NULL when the account that authored the row has been deleted.
    admin_id: Optional[int] = None
    admin_name: Optional[str] = None
    action: str
    target_type: str
    target_id: Optional[int] = None
    details: str
    created_at: datetime
    _created = field_validator("created_at", mode="before")(_none_to_dt)

    _str_fields = field_validator(
        "action", "target_type", "details", mode="before")(_none_to_str)

    class Config:
        from_attributes = True
