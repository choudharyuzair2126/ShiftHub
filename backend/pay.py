"""Shared pay parsing/normalization.

One parser for every surface pay is entered on: the Post-a-job form
(schema validator), job edit/draft/resubmit, and the AI assistant
(chat text). Employers write pay as "400/hr", "Rs 30,000/month",
"30k/month", "salary 30k", "tankhwah 35k", "1.5 lakh monthly",
"800/day" — all normalize to the canonical stored form
"Rs 30000/month" / "Rs 400/hr" / "Negotiable".
"""
import re

# Pay as employers actually write it. A bare amount with no
# unit/multiplier only counts after a pay word (salary/pay/
# tankhwah), so shift times ("5 to 12pm") are never read as pay
# when searching free text (AI assistant).
_PAY_AMOUNT = r"\d[\d,]*(?:\.\d+)?\s*(?:k|lakh|lac|hazar|thousand)?"
_PAY_UNIT = (r"(?:/\s*(?:hr|hour|day|week|month)"
             r"|per\s+(?:hour|day|week|month)"
             r"|hourly|daily|weekly|monthly)")
# Search version: finds a pay phrase inside free text (chat).
PAY_SEARCH_RE = re.compile(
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
# Strict version: the WHOLE field value must be one pay phrase
# (form/schema input). Bare amounts/ranges are allowed here — the
# field itself is the pay context.
_PAY_VALUE_RE = re.compile(
    r"^(?:negotiable"
    r"|(?:(?:give\s+)?(?:salary|pay|tankhwah|tankha|wages?)\s*"
    r"(?:is|:|=)?\s*)?"
    r"(?:rs\.?|pkr)?\s*" + _PAY_AMOUNT +
    r"(?:\s*-\s*(?:rs\.?|pkr)?\s*" + _PAY_AMOUNT + r")?"
    r"(?:\s*" + _PAY_UNIT + r")?)$",
    re.IGNORECASE)
_UNIT = {"hr": "/hr", "hour": "/hr", "hourly": "/hr", "day": "/day",
         "daily": "/day", "week": "/week", "weekly": "/week",
         "month": "/month", "monthly": "/month"}
_MULTIPLIER = {"k": 1000, "thousand": 1000, "hazar": 1000,
               "lakh": 100000, "lac": 100000}
# Realistic-amount bounds per unit (unchanged from the old schema
# validator): below Rs 50 or above the cap is a typo, not a wage.
_MAXIMUM = {"/hr": 10000, "/day": 50000, "/week": 100000,
            "/month": 200000}
_FORMAT_MSG = ("Pay must look like 'Rs 300/hr', 'Rs 1500/day', "
               "'30k/month', 'Rs 40000/month' or 'Negotiable'")
_UNREALISTIC_MSG = ("Pay amount looks unrealistic — enter a real "
                    "amount like 'Rs 300/hr', '30k/month' or "
                    "'Rs 40000/month'")


def _amounts_and_unit(found: str):
    """Parse the amounts + unit out of one matched pay phrase."""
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
        unit = "/hr" if amounts and amounts[0] < 2000 else "/month"
    return amounts, unit


def normalize_pay(raw: str) -> str:
    """Find pay in free text (AI assistant): 'salary 30k/month' ->
    'Rs 30000/month'. '' when nothing pay-like is present (caller
    may then suggest a rate)."""
    text = " ".join(str(raw or "").split())
    if text.lower() == "negotiable":
        return "Negotiable"
    m = PAY_SEARCH_RE.search(text)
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
    amounts, unit = _amounts_and_unit(found)
    amounts = [str(int(round(a))) for a in amounts]
    return f"Rs {'-'.join(amounts)}{unit}"


def normalize_pay_value(raw) -> str:
    """Validate + canonicalize a pay FIELD value (job create/update/
    draft/resubmit). '' stays ''. Raises ValueError with a
    user-facing message on gibberish or unrealistic amounts."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return ""
    text = " ".join(str(raw).strip().split())
    if text.lower() == "negotiable":
        return "Negotiable"
    if not _PAY_VALUE_RE.match(text):
        raise ValueError(_FORMAT_MSG)
    amounts, unit = _amounts_and_unit(text)
    amounts = [int(round(a)) for a in amounts]
    if (not amounts
            or any(a < 50 or a > _MAXIMUM[unit] for a in amounts)
            or (len(amounts) == 2 and amounts[0] > amounts[1])):
        raise ValueError(_UNREALISTIC_MSG)
    return f"Rs {'-'.join(str(a) for a in amounts)}{unit}"
