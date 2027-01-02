"""Pakistan city validation + gibberish-address detection.

City fields (registration, profile, job posting) must name a real city so
students/employers cannot enter random alphabets. Matching is
case-insensitive and returns the canonical spelling; a close miss gets a
"Did you mean ...?" hint.
"""
import difflib
import re
from datetime import datetime, timedelta

CITIES = [
    "Karachi", "Lahore", "Faisalabad", "Rawalpindi", "Gujranwala", "Peshawar",
    "Multan", "Hyderabad", "Islamabad", "Quetta", "Bahawalpur", "Sargodha",
    "Sialkot", "Sukkur", "Larkana", "Sheikhupura", "Rahim Yar Khan", "Jhang",
    "Dera Ghazi Khan", "Gujrat", "Sahiwal", "Wah Cantonment", "Mardan",
    "Kasur", "Okara", "Mingora", "Nawabshah", "Chiniot", "Kotri", "Kamoke",
    "Hafizabad", "Sadiqabad", "Mirpur Khas", "Burewala", "Kohat", "Khanewal",
    "Dera Ismail Khan", "Turbat", "Muzaffargarh", "Abbottabad", "Mandi Bahauddin",
    "Shikarpur", "Jacobabad", "Jhelum", "Khanpur", "Khuzdar", "Pakpattan",
    "Hub", "Daska", "Gojra", "Dadu", "Muridke", "Bahawalnagar", "Samundri",
    "Tando Adam", "Jaranwala", "Chishtian", "Attock", "Vehari", "Kot Addu",
    "Ferozewala", "Chakwal", "Gujranwala Cantonment", "Kamalia", "Umerkot",
    "Ahmedpur East", "Kot Abdul Malik", "Fateh Jang", "Arifwala", "Chichawatni",
    "Mianwali", "Toba Tek Singh", "Kundian", "Layyah", "Bhakkar", "Khairpur",
    "Narowal", "Mian Channu", "Bhalwal", "Pattoki", "Jampur", "Shakargarh",
    "Haroonabad", "Lodhran", "Hasilpur", "Mailsi", "Depalpur", "Renala Khurd",
    "Wazirabad", "Kharian", "Sambrial", "Pasrur", "Zafarwal", "Ali Pur",
    "Kahror Pacca", "Kabirwala", "Shujaabad", "Jalalpur Pirwala", "Taunsa",
    "Rajanpur", "Fazilpur", "Chak Jhumra", "Sangla Hill", "Shahkot", "Pir Mahal",
    "Tandlianwala", "Jhang Sadar", "Moro", "Hala", "Sehwan", "Mehar",
    "Kamber", "Ratodero", "Ghotki", "Mirpur Mathelo", "Daharki", "Pano Aqil",
    "Rohri", "Khairpur Nathan Shah", "Badin", "Matli", "Tando Allahyar",
    "Tando Muhammad Khan", "Digri", "Kunri", "Mithi", "Nagarparkar", "Islamkot",
    "Swabi", "Charsadda", "Nowshera", "Bannu", "Tank", "Lakki Marwat",
    "Hangu", "Karak", "Mansehra", "Haripur", "Batkhela", "Timergara",
    "Chitral", "Dir", "Buner", "Shangla", "Battagram", "Kohistan", "Gilgit",
    "Skardu", "Hunza", "Muzaffarabad", "Mirpur", "Kotli", "Bhimber", "Rawalakot",
    "Bagh", "Haveli", "Pallandri", "Gwadar", "Pasni", "Ormara", "Panjgur",
    "Kharan", "Nushki", "Chaman", "Zhob", "Loralai", "Sibi", "Mastung",
    "Kalat", "Lasbela", "Uthal", "Bela", "Taxila", "Murree", "Kotli Sattian",
    "Kallar Syedan", "Gujar Khan", "Dina", "Sohawa", "Pind Dadan Khan",
    "Lala Musa", "Sarai Alamgir", "Mandi Faizabad", "Nankana Sahib", "Shahdara",
    "Raiwind", "Kot Radha Kishan", "Chunian", "Ellahabad", "Phool Nagar",
    "Hujra Shah Muqeem", "Basirpur", "Haveli Lakha", "Minchinabad", "Fort Abbas",
    "Donga Bonga", "Sillanwali", "Shahpur", "Bhera", "Kot Momin",
    "Malakwal", "Phalia", "Pind Dadan Khan", "Talagang", "Lawa", "Kallar Kahar",
    "Choa Saidan Shah", "Jand", "Pindi Gheb", "Hasan Abdal", "Fatehjang",
    "Khushab", "Shorkot", "Farooqabad", "Kala Shah Kaku", "Joharabad",
    "Dijkot", "Lalian", "Bhowana", "Dera Allah Yar", "Usta Muhammad",
    "Taunsa Sharif", "Quaidabad", "Noorpur Thal", "Kotli Loharan",
    "Warburton", "Safdarabad", "Sangla", "Mandi Warburton", "Chak Jhumra",
    "Khurrianwala", "Satiana", "Mamu Kanjan", "Garh Maharaja", "Ahmadpur Sial",
    "Kot Sultan", "Fatehpur", "Karor Lal Esan", "Chowk Azam", "Dunyapur",
    "Kehror Pakka", "Mailsi", "Jalla Araeen", "Vehari", "Burewala",
    "Gaggo Mandi", "Arifwala", "Qaboola", "Pakpattan", "Malka Hans",
    "Noor Shah", "Kassowal", "Harappa", "Chichawatni", "Ghaziabad",
    "Mian Channu", "Tulamba", "Khanewal", "Kabirwala", "Abdul Hakim",
    "Shorkot Cantt", "Toba Tek Singh", "Pir Mahal", "Kamalia", "Rajana",
    "Samundri", "Tandlianwala", "Jaranwala", "Khurrianwala", "Dijkot",
    "Sargodha", "Bhalwal", "Kot Momin", "Sillanwali", "Shahpur Saddar",
    "Sahiwal Sargodha", "Farooqa", "Jhawarian", "Mid Ranjha", "Bhera",
    "Malakwal", "Phalia", "Mandi Bahauddin", "Kuthiala Sheikhan",
    "Chakwal", "Talagang", "Choa Saidan Shah", "Kallar Kahar", "Buchal Kalan",
    "Attock", "Hasan Abdal", "Fateh Jang", "Jand", "Pindi Gheb", "Hazro",
    "Kamra", "Basala", "Gondal", "Taxila", "Wah", "Havelian", "Haripur",
    "Mansehra", "Balakot", "Oghi", "Shinkiari", "Battagram", "Allai",
    "Swabi", "Topi", "Zaida", "Charsadda", "Tangi", "Shabqadar", "Nowshera",
    "Pabbi", "Risalpur", "Mardan", "Takht Bhai", "Katlang", "Rustam",
    "Bannu", "Domel", "Kakki", "Lakki Marwat", "Serai Naurang", "Tank",
    "Dera Ismail Khan", "Paharpur", "Kulachi", "Paroa", "Hangu", "Thall",
    "Kohat", "Lachi", "Karak", "Banda Daud Shah", "Takht-e-Nasrati",
    "Kandhkot", "Kashmore", "Tangwani", "Thul", "Garhi Khairo", "Ratodero",
    "Dokri", "Bakrani", "Warah", "Qambar", "Shahdadkot", "Miro Khan",
    "Dadu", "Mehar", "Khairpur Nathan Shah", "Johi", "Sehwan Sharif",
    "Bhan Syedabad", "Kotri", "Jamshoro", "Hala", "Matiari", "Saeedabad",
    "Tando Adam", "Shahdadpur", "Sanghar", "Khipro", "Tando Allahyar",
    "Chamber", "Mirpur Khas", "Digri", "Jhuddo", "Naukot", "Umerkot",
    "Kunri", "Samaro", "Badin", "Matli", "Talhar", "Tando Bago", "Golarchi",
    "Thatta", "Makli", "Sujawal", "Mirpur Bathoro", "Jati", "Keti Bandar",
    "Gharo", "Dhabeji", "Bin Qasim", "Malir", "Korangi", "Landhi",
    "Hub Chowki", "Windar", "Uthal", "Bela", "Ormara", "Pasni", "Jiwani",
    "Turbat", "Tump", "Mand", "Panjgur", "Washuk", "Kharan", "Nushki",
    "Dalbandin", "Chagai", "Nokundi", "Quetta", "Pishin", "Killa Abdullah",
    "Chaman", "Killa Saifullah", "Zhob", "Sherani", "Loralai", "Duki",
    "Barkhan", "Musakhel", "Sibi", "Harnai", "Ziarat", "Mastung", "Kalat",
    "Surab", "Khuzdar", "Wadh", "Awaran", "Lasbela", "Sonmiani",
]
# de-duplicate, keep order
CITIES = list(dict.fromkeys(CITIES))
_LOOKUP = {c.lower(): c for c in CITIES}
# common spelling variants
_LOOKUP.update({
    "sahiwal city": "Sahiwal", "arif wala": "Arifwala",
    "rahimyar khan": "Rahim Yar Khan", "dg khan": "Dera Ghazi Khan",
    "di khan": "Dera Ismail Khan", "isb": "Islamabad",
})


_CITY_SUFFIXES = {"cantt", "cantonment", "district", "city", "south", "north",
                  "east", "west", "sadar", "tehsil"}
# Urdu (Arabic-script) city names are allowed; the AI check verifies them.
_CANONICAL_CITY_RE = re.compile(r"^[A-Za-z\u0600-\u06FF][A-Za-z\u0600-\u06FF '\-]*$")
_ARABIC_RE = re.compile(r"[\u0600-\u06FF]")


def _normalize_city(value: str) -> str:
    return " ".join((value or "").strip().split())


def _strip_city_suffixes(value: str) -> str:
    parts = _normalize_city(value).lower().split()
    while len(parts) > 1 and parts[-1] in _CITY_SUFFIXES:
        parts.pop()
    return " ".join(parts)


def _listed_city(value: str):
    """Manual-list lookup, including trailing qualifier variants."""
    v = _normalize_city(value)
    hit = _LOOKUP.get(v.lower())
    if hit:
        return hit
    parts = v.lower().split()
    while len(parts) > 1 and parts[-1] in _CITY_SUFFIXES:
        parts.pop()
        hit = _LOOKUP.get(" ".join(parts))
        if hit:
            return hit
    return None


def _city_error(value: str, verified: bool = False) -> ValueError:
    close = difflib.get_close_matches(value.lower(), list(_LOOKUP), n=1, cutoff=0.75)
    hint = f" Did you mean {_LOOKUP[close[0]]}?" if close else ""
    if verified:
        return ValueError(
            f"'{value}' could not be verified as a city in Pakistan.{hint} "
            "Please check the spelling or enter a nearby well-known city.")
    return ValueError(
        f"'{value}' is not a recognized city in Pakistan.{hint} "
        "Please enter a real city name.")


def validate_city_fast(value: str) -> str:
    """Fast, event-loop-safe city validation for Pydantic schemas.

    Listed cities are canonicalized and obvious gibberish is rejected.
    A plausible city missing from the manual list passes through in
    normalized form; the endpoint MUST then call validate_city() (the
    full AI-backed check) from a sync endpoint/threadpool before storing
    it. This function itself never calls AI or touches the database.
    """
    v = _normalize_city(value)
    if not v:
        raise ValueError("City is required")
    hit = _listed_city(v)
    if hit:
        return hit
    if _looks_like_gibberish(v):
        raise _city_error(v)
    return v


def validate_city(value: str) -> str:
    """Full city validation, including the potentially slow AI fallback.

    Call only from sync endpoints (FastAPI threadpool) or explicitly via
    run_in_threadpool from async endpoints — never from a schema
    validator, which runs on the event loop.
    """
    v = validate_city_fast(value)
    hit = _listed_city(v)
    if hit:
        return hit
    canonical = _ai_verified_city(v)
    if canonical:
        return canonical
    raise _city_error(v, verified=True)


def _looks_like_gibberish(v: str) -> bool:
    # Urdu-script city: not gibberish by Latin rules; AI check decides.
    if _ARABIC_RE.search(v) and not re.search(r"[A-Za-z]{3,}", v):
        return False
    letters = "".join(re.findall(r"[A-Za-z]", v)).lower()
    if len(letters) < 3:
        return True
    if any(m in letters for m in _KEYBOARD_MASH):
        return True
    if re.search(r"(.)\1{3,}", letters):
        return True
    if not any(c in _VOWELS for c in letters):
        return True
    if re.search(r"[^aeiou]{7,}", letters):
        return True
    return False


def _ai_verified_city(v: str):
    """AI fallback for cities missing from the manual list.

    Cached in city_checks: negative verdicts are re-checked after
    30 days and positive verdicts after 180 days, so one AI mistake is
    not permanent. Returns canonical spelling or None.
    """
    key = _strip_city_suffixes(v)[:80]  # VARCHAR(80) cache key
    stale = None
    try:
        from .database import SessionLocal
        from .models import CityCheck
        db = SessionLocal()
        try:
            row = db.query(CityCheck).filter(CityCheck.name_lower == key).first()
            if row is not None:
                ttl = timedelta(days=180 if row.is_real else 30)
                created = row.created_at or datetime.min
                if datetime.utcnow() - created < ttl:
                    if not row.is_real:
                        return None
                    # Legacy cache rows predate the charset check; never
                    # serve a canonical that would fail it today — but
                    # re-ask the AI now instead of rejecting until TTL.
                    if row.canonical and _CANONICAL_CITY_RE.fullmatch(row.canonical):
                        return row.canonical
                    stale = (False, "")
                stale = (bool(row.is_real), row.canonical or "")
                if stale[1] and not _CANONICAL_CITY_RE.fullmatch(stale[1]):
                    stale = (False, "")
        finally:
            db.close()
    except Exception:
        pass  # cache is an optimization, never a blocker

    try:
        from .services.ai_service import check_city_with_ai
        result = check_city_with_ai(v)
    except Exception:
        result = None
    if result is None:
        # AI unavailable: do not cache. A stale positive verdict is safer
        # for availability than locking a real town out during an outage;
        # stale negatives / no cache still fail closed.
        return stale[1] if stale and stale[0] and stale[1] else None

    is_real, canonical = result
    canonical = _normalize_city(canonical or "")[:80]
    if is_real and canonical and _CANONICAL_CITY_RE.fullmatch(canonical):
        ratio = difflib.SequenceMatcher(None, key, canonical.lower()).ratio()
        # Urdu input vs English canonical (or vice versa) has a low
        # string ratio by script alone; don't reject on that.
        if ratio < 0.55 and not _ARABIC_RE.search(key + canonical):
            is_real, canonical = False, ""
    else:
        is_real, canonical = False, ""

    try:
        from .database import SessionLocal
        from .models import CityCheck
        db = SessionLocal()
        try:
            row = db.query(CityCheck).filter(CityCheck.name_lower == key).first()
            if row is None:
                db.add(CityCheck(name_lower=key, is_real=is_real,
                                 canonical=canonical,
                                 created_at=datetime.utcnow()))
            else:
                row.is_real = is_real
                row.canonical = canonical
                row.created_at = datetime.utcnow()
            db.commit()
        except Exception:
            db.rollback()  # concurrent insert won; its verdict stands
        finally:
            db.close()
    except Exception:
        pass
    return canonical if is_real else None


_KEYBOARD_MASH = ("qwerty", "asdf", "zxcv", "qwer", "asdfgh", "zxcvbn", "poiuy", "lkjhg", "mnbvc")
_VOWELS = set("aeiou")
_OK_SHORT = {"st", "rd", "blk", "no", "nr", "opp", "main", "gt", "nh", "fc", "dc"}


def looks_gibberish(text: str) -> bool:
    """Light random-alphabet check shared by address/title validation."""
    words = re.findall(r"[A-Za-z]+|[\u0600-\u06FF]+", text or "")
    latin_words = [w for w in words if re.fullmatch(r"[A-Za-z]+", w)]
    # 'qwerty' as a standalone word (e.g. "Qwerty keyboard trainer") is a
    # real word, not keyboard mash; longer mash containing it still fails.
    mash_words = [w for w in latin_words if w.lower() != "qwerty"]
    letters = "".join(mash_words).lower()
    if not words:
        return True
    if not letters:
        # Only Urdu words (fine) or only the word 'qwerty' (also a word).
        return False
    if any(m in letters for m in _KEYBOARD_MASH):
        return True
    if re.search(r"(.)\1{3,}", letters):
        return True
    if any(w in ("lorem", "ipsum", "dolor") for w in (x.lower() for x in words)):
        return True
    # Punctuation mash: a.s.d.f.g.h -> run of single-letter words.
    run = 0
    for w in latin_words:
        run = run + 1 if len(w) == 1 else 0
        if run >= 3:
            return True
    # Repeated same word: "banana banana street".
    lowered = [w.lower() for w in words]
    for a, b in zip(lowered, lowered[1:]):
        if a == b and len(a) >= 3:
            return True
    return False


def validate_title(value: str) -> str:
    """Light gibberish check for job titles (M4)."""
    v = " ".join((value or "").strip().split())
    if not v:
        raise ValueError("Title is required")
    words = re.findall(r"[A-Za-z]+", v)
    if looks_gibberish(v):
        raise ValueError("Please enter a real job title — random letters are not accepted.")
    for w in words:
        wl = w.lower()
        if len(wl) >= 5 and not any(c in _VOWELS for c in wl):
            raise ValueError("Please enter a real job title — random letters are not accepted.")
    return v


def validate_address(value: str) -> str:
    """Reject random-alphabet addresses. Empty stays empty (optional field)."""
    v = " ".join((value or "").strip().split())
    if not v:
        return ""
    def bad():
        raise ValueError("Please enter a real address (e.g. 'Main Bazaar Road, near Jamia Masjid') — random letters are not accepted.")
    # Rural chak addresses: "Chak 45/10-R", "Chak 12, near school".
    if re.match(r"(?i)chak\s+\d+(\s*/\s*\d+)?(\s*-\s*[a-z])?\b", v):
        rest = re.sub(r"(?i)^chak\s+\d+(\s*/\s*\d+)?(\s*-\s*[a-z])?", "", v).strip(" ,-")
        if not rest or not looks_gibberish(rest):
            return v
        bad()
    words = re.findall(r"[A-Za-z]+|[\u0600-\u06FF]+", v)
    latin_words = [w for w in words if re.fullmatch(r"[A-Za-z]+", w)]
    letters = "".join(words).lower()
    if len(words) < 2 or len(letters) < 5:
        bad()
    if looks_gibberish(v):
        bad()
    has_arabic = bool(_ARABIC_RE.search(v))
    latin_letters = "".join(latin_words).lower()
    if latin_letters and not has_arabic:
        vowel_ratio = sum(1 for c in latin_letters if c in _VOWELS) / len(latin_letters)
        if vowel_ratio < 0.18:
            bad()
    for w in latin_words:
        wl = w.lower()
        if len(wl) >= 4 and wl not in _OK_SHORT and not any(c in _VOWELS for c in wl):
            bad()
        if re.search(r"[^aeiou]{6,}", wl):
            bad()
    return v
