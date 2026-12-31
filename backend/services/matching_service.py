"""Deterministic student<->job match score (0-100).

This is the ONE score source for the applicants list, the stored
Application.match_score (refreshed on apply / auto-shortlist), the
CSV export and the job-detail match endpoint: all of them call
match_score() on the current profile/job, so they can never disagree
with each other. (Recommended-jobs may replace it with an AI score;
that is a separate, labelled ranking signal.)

Components (max 100, no free base points):
  skills     60  share of the job's required skills the student has
  city       15  same city (10 for a containing variant, e.g. Cantt)
  experience 15  scaled by stated duration, full at 2+ years;
                 "0 years" / "Fresher" / "no experience" = 0
  education  10  only on a real field-token overlap with the job;
                 no overlap = 0 (having a degree alone earns nothing)

A job that lists NO required skills does not hand out free skill
points: the skills component is excluded and the remaining 40 points
are rescaled to 100, so a same-city experienced student can still
clear the recommended-jobs threshold (>= 50) on merit, while an
empty profile scores 0. Threshold behaviour is otherwise unchanged:
>= 50 is "recommended" in jobs.recommended.
"""
import re
from typing import List

from ..models import Job, User

_EDU_STOPWORDS = {
    "university", "college", "school", "degree", "bachelor", "bachelors",
    "master", "masters", "bs", "ms", "bsc", "msc", "ba", "ma", "bba",
    "mba", "intermediate", "matric", "fsc", "fa", "ics", "icom",
    "student", "graduate", "undergraduate", "semester", "cgpa", "gpa",
    "the", "and", "of", "in", "from", "at",
}

_NO_EXPERIENCE = {
    "", "fresher", "none", "0", "no experience", "no exp", "nil",
    "not yet", "student",
}


def _tokenize(items) -> set:
    # Tolerate skills stored as a single string or with non-string items.
    if isinstance(items, str):
        items = items.split(",")
    out = set()
    for i in items or []:
        if not isinstance(i, str):
            continue
        for t in re.split(r"[^a-z0-9+#.]+", i.lower()):
            t = t.strip(".")
            if t:
                out.add(t)
    return out


def _experience_points(experience) -> float:
    """0-15 by stated duration. Explicit zero/fresher = 0 (the old
    code gave "0 years" full points for merely being non-empty)."""
    text = " ".join(str(experience or "").strip().lower().split())
    if text in _NO_EXPERIENCE:
        return 0.0
    if re.search(r"\b(no|zero|0)\s*(years?|yrs?|months?)?\s*"
                 r"(of\s+)?(experience|exp)?\b", text) and \
            not re.search(r"[1-9]", text):
        return 0.0
    months = 0.0
    m = re.search(r"(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)", text)
    if m:
        months += float(m.group(1)) * 12
    m = re.search(r"(\d+(?:\.\d+)?)\s*\+?\s*(?:months?|mos?)", text)
    if m:
        months += float(m.group(1))
    if months > 0:
        # Any real experience earns something; full marks at 2 years.
        return round(max(5.0, 15.0 * min(1.0, months / 24.0)), 1)
    if "less than" in text and "month" in text:
        return 5.0
    # Unparseable free text ("worked at a cafe"): partial credit,
    # never the full 15 an unverifiable claim used to get.
    return 7.5


def match_score(student: User, job: Job) -> float:
    s_skills = _tokenize(getattr(student, "skills", None))
    j_skills = _tokenize(getattr(job, "required_skills", None))

    # City (15)
    city_points = 0.0
    s_city = (getattr(student, "city", "") or "").strip().lower()
    j_city = (getattr(job, "city", "") or "").strip().lower()
    if s_city and j_city:
        if s_city == j_city:
            city_points = 15.0
        elif s_city in j_city or j_city in s_city:
            city_points = 10.0

    # Experience (15)
    exp_points = _experience_points(getattr(student, "experience", ""))

    # Education (10): real overlap only, generic degree words excluded.
    edu_points = 0.0
    education = getattr(student, "education", "") or ""
    if education.strip():
        edu_tokens = {t for t in _tokenize([education])
                      if len(t) >= 3 and t not in _EDU_STOPWORDS}
        job_tokens = _tokenize([
            f"{getattr(job, 'title', '') or ''} "
            f"{getattr(job, 'category', '') or ''} "
            f"{getattr(job, 'description', '') or ''} "
            f"{' '.join(sorted(j_skills))}"])
        if edu_tokens & job_tokens:
            edu_points = 10.0

    non_skill = city_points + exp_points + edu_points  # max 40
    if j_skills:
        score = (len(s_skills & j_skills) / len(j_skills)) * 60 + non_skill
    else:
        # No skills listed: exclude the component, rescale the rest.
        score = non_skill / 40.0 * 100.0
    return round(max(0.0, min(score, 100.0)), 1)


def rank_jobs(student: User, jobs: List[Job]) -> List[dict]:
    out = [{"job": j, "score": match_score(student, j)} for j in jobs]
    # Deterministic tie-break: newest first, then highest id.
    out.sort(key=lambda x: (x["score"],
                            x["job"].created_at.timestamp()
                            if getattr(x["job"], "created_at", None) else 0,
                            getattr(x["job"], "id", 0) or 0),
             reverse=True)
    return out
