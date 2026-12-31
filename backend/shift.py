"""Shift text normalization.

Employers type the shift by hand, so the same evening shift arrives
as "Evenings 5-9 PM", "5-9 PM", "5pm-9pm" or "17:00-21:00". The
shift filter buckets (Morning/Afternoon/Evening/Night/Flexible/
Weekend) need a period word to match, so a bare "5-9 PM" used to be
invisible under the Evening filter and showed no period label.

normalize_shift() rewrites a parseable time range to the canonical
"Evening (5–9 PM)" form, inferring the period from the start time.
Ambiguous text with no am/pm and no 24-hour clue ("5-9") is left
exactly as typed — guessing would mislabel real shifts. Non-time
shifts ("Flexible", "Weekends", "Rotational") pass through, with
only period-word casing/plurals canonicalized.

shift_matches() is the filter twin: it checks the explicit period
word AND the period inferred from the times, so legacy rows stored
as "5-9 PM" match the Evening filter before anyone edits them.
"""
import re

PERIODS = ("Morning", "Afternoon", "Evening", "Night")
_PERIOD_RE = re.compile(r"\b(mornings?|afternoons?|evenings?|nights?)\b",
                        re.IGNORECASE)
# Words that add nothing once the canonical form is built.
_FILLER = {"shift", "shifts", "timing", "timings", "time", "times",
           "hours", "hour", "from", "daily", "every", "day", "days"}

_TIME = r"(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?"
_RANGE_RE = re.compile(
    _TIME + r"\s*(?:[-–—]|to)\s*" + _TIME, re.IGNORECASE)
_SINGLE_RE = re.compile(r"(?<![\d:.])" + _TIME + r"(?![\d:])",
                        re.IGNORECASE)


def _period_for(start_minutes: int) -> str:
    hour = start_minutes // 60
    if 5 <= hour < 12:
        return "Morning"
    if 12 <= hour < 17:
        return "Afternoon"
    if 17 <= hour < 21:
        return "Evening"
    return "Night"


def _candidates(hour: int, minute: int, meridiem):
    """Possible minutes-since-midnight for one parsed time.

    With am/pm there is exactly one. A 24-hour value (>12 or 0) is
    also exact. A bare 1-12 hour could be either half of the day,
    so both are returned and the range logic picks the pairing
    that makes a sane shift length."""
    if minute > 59 or hour > 23:
        return []
    if meridiem:
        if not 1 <= hour <= 12:
            return []
        base = (hour % 12) * 60 + minute
        return [base + (720 if meridiem.startswith("p") else 0)]
    if hour == 0 or hour > 12:
        return [hour * 60 + minute]
    base = (hour % 12) * 60 + minute  # bare 12 = midnight or noon
    return [base, base + 720]


def _parse_range(text: str):
    """(start_min, end_min, match) for a time range, or None.

    "9-1 PM" means 9 AM–1 PM and "5-9 PM" means 5–9 PM: when only
    one end carries am/pm (or a 24-hour clue), the other end is
    chosen so the shift lasts a plausible length (shortest
    positive duration wins, capped at 16h). A range with no am/pm
    and no 24-hour clue at all ("5-9") is ambiguous -> None."""
    m = _RANGE_RE.search(text)
    if not m:
        return None
    h1, m1, mer1, h2, m2, mer2 = m.groups()
    mer1 = mer1.lower().replace(".", "") if mer1 else None
    mer2 = mer2.lower().replace(".", "") if mer2 else None
    h1, h2 = int(h1), int(h2)
    m1, m2 = int(m1 or 0), int(m2 or 0)
    if not mer1 and not mer2 and h1 <= 12 and h2 <= 12 \
            and h1 != 0 and h2 != 0:
        return None  # "5-9" — could be morning or evening; don't guess
    starts = _candidates(h1, m1, mer1)
    ends = _candidates(h2, m2, mer2)
    if not starts or not ends:
        return None
    best = None
    for start in starts:
        for end in ends:
            duration = (end - start) % 1440 or 1440
            if duration <= 16 * 60 and (best is None
                                        or duration < best[0]):
                best = (duration, start, end)
    if best is None:
        return None
    return best[1], best[2], m


def _parse_single(text: str):
    """(start_min, match) for a lone time like "5 PM" / "17:00"."""
    m = _SINGLE_RE.search(text)
    if not m:
        return None
    hour, minute, mer = m.groups()
    hour, minute = int(hour), int(minute or 0)
    mer = mer.lower().replace(".", "") if mer else None
    if not mer and 1 <= hour <= 12:
        return None  # bare "5" says nothing
    if not mer and minute == 0 and ":" not in m.group(0) \
            and "." not in m.group(0):
        return None  # bare "17" is not clearly a time
    values = _candidates(hour, minute, mer)
    if len(values) != 1:
        return None
    return values[0], m


def _fmt(minutes: int, with_meridiem: bool = True) -> str:
    hour24, minute = divmod(minutes % 1440, 60)
    hour12 = hour24 % 12 or 12
    text = str(hour12) + (f":{minute:02d}" if minute else "")
    if with_meridiem:
        text += " AM" if hour24 < 12 else " PM"
    return text


def _fmt_range(start: int, end: int) -> str:
    # Idempotence: dropping the start meridiem ("9–12 AM" for
    # 9 AM-12 AM) re-parses to the SHORTER pairing (9 PM-12 AM), so
    # any range longer than 12h must keep BOTH meridiems. Shorter
    # ranges keep the compact "5–9 PM" form: the shortest-pairing
    # rule in _parse_range recovers them exactly.
    duration = (end - start) % 1440
    same_half = (start % 1440 < 720) == (end % 1440 < 720)
    return f"{_fmt(start, not same_half or duration > 720)}–{_fmt(end)}"


def _explicit_range_duration(text: str):
    """Exact duration (minutes) of a range whose BOTH ends are
    unambiguous (both carry am/pm, or a 24-hour value), else None.
    Equal ends give 0 (a 24h/zero shift). One-meridiem ranges like
    "9-2 AM" are inference, not explicit, so they return None."""
    m = _RANGE_RE.search(text or "")
    if not m:
        return None
    h1, m1, mer1, h2, m2, mer2 = m.groups()
    mer1 = mer1.lower().replace(".", "") if mer1 else None
    mer2 = mer2.lower().replace(".", "") if mer2 else None
    starts = _candidates(int(h1), int(m1 or 0), mer1)
    ends = _candidates(int(h2), int(m2 or 0), mer2)
    if len(starts) != 1 or len(ends) != 1:
        return None
    return (ends[0] - starts[0]) % 1440


def shift_error(value):
    """422-worthy shift problem, or None. An explicit range longer
    than 16h (or with equal start/end) is rejected at the schema
    instead of being silently mangled into a different shift; the
    picker already blocks these, this is the API twin."""
    text = " ".join(str(value or "").split())
    if not text:
        return None
    duration = _explicit_range_duration(text)
    if duration is None:
        return None
    if duration == 0:
        return ("Shift start and end times are the same — "
                "pick a real shift length (up to 16 hours)")
    if duration > 16 * 60:
        return ("That shift is longer than 16 hours — "
                "check the start and end times")
    return None


def _explicit_period(text: str):
    m = _PERIOD_RE.search(text or "")
    if not m:
        return None
    return m.group(1).lower().rstrip("s").capitalize()


def _residual(text: str, match) -> str:
    """Meaningful words around the time range ("Weekends 5-9 PM" ->
    "Weekend"), with the period word and filler dropped."""
    rest = (text[:match.start()] + " " + text[match.end():])
    rest = _PERIOD_RE.sub(" ", rest)
    words = []
    for word in re.findall(r"[A-Za-z][A-Za-z/-]*", rest):
        low = word.lower()
        if low in _FILLER:
            continue
        if low in ("weekends",):
            word = "Weekend"
        elif low in ("weekend", "flexible", "rotational"):
            word = low.capitalize()
        words.append(word)
    return " ".join(words)[:40].strip()


def normalize_shift(value) -> str:
    """Canonical stored form: "Evening (5–9 PM)", keeping any
    qualifier ("Weekend Evening (5–9 PM)"). Unparseable or
    ambiguous text is returned trimmed but otherwise untouched."""
    text = " ".join(str(value or "").split())
    if not text:
        return ""
    if shift_error(text):
        # Legacy/display path: preserve the employer's text exactly
        # rather than mangling a >16h range into a lone start time.
        # (Create/edit reject it via schemas._shift_checked.)
        return text[:60].strip()
    parsed = _parse_range(text)
    if parsed:
        start, end, match = parsed
        period = _explicit_period(text) or _period_for(start)
        prefix = " ".join(p for p in (_residual(text, match), period) if p)
        return f"{prefix} ({_fmt_range(start, end)})"[:60].strip()
    single = _parse_single(text)
    if single:
        start, match = single
        period = _explicit_period(text) or _period_for(start)
        prefix = " ".join(p for p in (_residual(text, match), period) if p)
        return f"{prefix} ({_fmt(start)})"[:60].strip()
    # No usable time: canonicalize a period word's casing/plural in
    # place ("evenings" -> "Evening", "NIGHT shift" -> "Night shift")
    # and leave everything else exactly as typed.
    return _PERIOD_RE.sub(
        lambda m: m.group(1).lower().rstrip("s").capitalize(), text)


def shift_period(value):
    """Period bucket for a stored shift: the explicit word if the
    employer wrote one, else inferred from the start time, else
    None. This is what lets a legacy "5-9 PM" row match Evening."""
    text = " ".join(str(value or "").split())
    if not text:
        return None
    explicit = _explicit_period(text)
    if explicit:
        return explicit
    parsed = _parse_range(text)
    if parsed:
        return _period_for(parsed[0])
    single = _parse_single(text)
    if single:
        return _period_for(single[0])
    return None


def shift_matches(value, bucket: str) -> bool:
    """Filter test for one stored shift against an allowlisted
    bucket. A job can match two buckets ("Weekend Evening (5–9
    PM)" is both Weekend and Evening); an explicit period word
    wins over the inferred one, so "Evening 9 AM–1 PM" (employer's
    own label) does not also appear under Morning."""
    text = " ".join(str(value or "").split())
    if not text or not bucket:
        return False
    if bucket in PERIODS:
        return shift_period(text) == bucket
    # Flexible / Weekend: word match, plural tolerant.
    return bool(re.search(r"\b" + re.escape(bucket.lower()) + r"s?\b",
                          text.lower()))
