from datetime import datetime
from typing import List, Optional
from pydantic import BaseModel, EmailStr, Field, field_validator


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
    for item in v:
        if isinstance(item, str) and item.strip():
            out.append(item.strip()[:60])
    return out[:30]

class UserRegister(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6)
    full_name: str = Field(min_length=1, max_length=120)
    role: str = "student"
    city: Optional[str] = Field(default="", max_length=80)
    company_name: Optional[str] = Field(default="", max_length=120)

    _check_name = field_validator("full_name")(_non_empty)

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
    resume_path: Optional[str] = ""
    created_at: datetime

    @field_validator("skills", mode="before")
    @classmethod
    def _skills_tolerant(cls, v):
        return _clean_skills(v) or []

    class Config:
        from_attributes = True

class UserUpdate(BaseModel):
    full_name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    city: Optional[str] = Field(default=None, max_length=80)
    phone: Optional[str] = Field(default=None, max_length=30)
    bio: Optional[str] = Field(default=None, max_length=2000)
    skills: Optional[List[str]] = None
    education: Optional[str] = Field(default=None, max_length=255)
    experience: Optional[str] = Field(default=None, max_length=255)
    company_name: Optional[str] = Field(default=None, max_length=120)

    _check_name = field_validator("full_name")(_non_empty)
    _check_skills = field_validator("skills")(_clean_skills)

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
    required_skills: Optional[List[str]] = []
    shift: Optional[str] = Field(default="", max_length=60)
    # Idempotency key sent by the frontend so a double-click/retry of the
    # same submission returns the same job instead of creating a copy.
    client_request_id: Optional[str] = Field(default=None, max_length=64)

    _check_required = field_validator("title", "description", "city")(_non_empty)
    _check_skills = field_validator("required_skills")(_clean_skills)

class JobDraftRequest(BaseModel):
    title: str = Field(min_length=1, max_length=150)
    pay: Optional[str] = Field(default="", max_length=60)
    city: Optional[str] = Field(default="", max_length=80)
    category: Optional[str] = "General"
    job_type: Optional[str] = "Part-time"
    shift: Optional[str] = Field(default="", max_length=60)
    address: Optional[str] = Field(default="", max_length=200)

class JobDraftResponse(BaseModel):
    title: str
    description: str
    category: str
    city: str
    address: str
    pay: str
    job_type: str
    required_skills: List[str] = Field(default_factory=list)
    shift: str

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
    created_at: datetime
    employer_id: int
    employer_name: Optional[str] = None
    company_name: Optional[str] = None
    employer_verification_status: Optional[str] = "unverified"
    match_reason: Optional[str] = None # <--- NEW: Stores the AI reasoning
    
    class Config:
        from_attributes = True

class ApplicationCreate(BaseModel):
    cover_note: Optional[str] = Field(default="", max_length=2000)

class ApplicationOut(BaseModel):
    id: int
    job_id: int
    student_id: int
    cover_note: str
    status: str
    match_score: float
    created_at: datetime
    
    job_title: Optional[str] = None
    job_city: Optional[str] = None
    job_pay: Optional[str] = None
    employer_name: Optional[str] = None
    company_name: Optional[str] = None

    student_name: Optional[str] = None
    student_email: Optional[str] = None
    student_city: Optional[str] = None
    student_phone: Optional[str] = None
    student_bio: Optional[str] = None
    student_skills: Optional[List[str]] = None
    student_education: Optional[str] = None
    student_experience: Optional[str] = None
    student_resume_path: Optional[str] = None
    student_verification_status: Optional[str] = "unverified"
    class Config:
        from_attributes = True

class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=1000)
    history: Optional[List[dict]] = Field(default=[], max_length=10)

    _check_message = field_validator("message")(_non_empty)

class ForgotPassword(BaseModel):
    email: EmailStr

class ResetPassword(BaseModel):
    token: str
    new_password: str = Field(min_length=6)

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
    sender_name: Optional[str] = None
    class Config:
        from_attributes = True

class NotificationOut(BaseModel):
    id: int
    application_id: Optional[int] = None
    type: Optional[str] = "info"
    title: str
    content: str
    is_read: bool
    created_at: datetime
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
    files: List[VerificationFileOut] = []
    # Enriched for the admin queue
    user_name: Optional[str] = None
    user_email: Optional[str] = None
    user_city: Optional[str] = None
    user_phone: Optional[str] = None
    class Config:
        from_attributes = True

class VerificationStatusOut(BaseModel):
    verification_status: str
    latest_request: Optional[VerificationRequestOut] = None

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
    reason: Optional[str] = Field(default="", max_length=1000)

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
    created_at: datetime
    jobs_count: int = 0
    applications_count: int = 0
    class Config:
        from_attributes = True

class AdminJobOut(JobOut):
    applicant_count: int = 0

class AdminApplicationOut(BaseModel):
    id: int
    job_id: int
    job_title: Optional[str] = None
    student_id: int
    student_name: Optional[str] = None
    employer_name: Optional[str] = None
    status: str
    match_score: float
    created_at: datetime
    class Config:
        from_attributes = True

class AuditLogOut(BaseModel):
    id: int
    admin_id: int
    admin_name: Optional[str] = None
    action: str
    target_type: str
    target_id: Optional[int] = None
    details: str
    created_at: datetime
    class Config:
        from_attributes = True
