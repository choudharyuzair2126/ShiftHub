"""Pakistan city validation + gibberish-address detection.

City fields (registration, profile, job posting) must name a real city so
students/employers cannot enter random alphabets. Matching is
case-insensitive and returns the canonical spelling; a close miss gets a
"Did you mean ...?" hint.
"""
import difflib
import re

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


def validate_city(value: str) -> str:
    """Return canonical city name or raise ValueError."""
    v = " ".join((value or "").strip().split())
    if not v:
        raise ValueError("City is required")
    hit = _LOOKUP.get(v.lower())
    if hit:
        return hit
    close = difflib.get_close_matches(v.lower(), list(_LOOKUP), n=1, cutoff=0.75)
    hint = f" Did you mean {_LOOKUP[close[0]]}?" if close else ""
    raise ValueError(f"'{v}' is not a recognized city in Pakistan.{hint} Please enter a real city name.")


_KEYBOARD_MASH = ("qwerty", "asdf", "zxcv", "qwer", "asdfgh", "zxcvbn", "poiuy", "lkjhg", "mnbvc")
_VOWELS = set("aeiou")
_OK_SHORT = {"st", "rd", "blk", "no", "nr", "opp", "main", "gt", "nh", "fc", "dc"}


def validate_address(value: str) -> str:
    """Reject random-alphabet addresses. Empty stays empty (optional field)."""
    v = " ".join((value or "").strip().split())
    if not v:
        return ""
    words = re.findall(r"[A-Za-z]+", v)
    letters = "".join(words).lower()
    def bad():
        raise ValueError("Please enter a real address (e.g. 'Main Bazaar Road, near Jamia Masjid') — random letters are not accepted.")
    if len(v) < 8 or len(words) < 2 or len(letters) < 6:
        bad()
    low = v.lower()
    if any(m in low.replace(" ", "") for m in _KEYBOARD_MASH):
        bad()
    if re.search(r"(.)\1{3,}", letters):
        bad()
    vowel_ratio = sum(1 for c in letters if c in _VOWELS) / max(len(letters), 1)
    if vowel_ratio < 0.18:
        bad()
    for w in words:
        wl = w.lower()
        if len(wl) >= 4 and wl not in _OK_SHORT and not any(c in _VOWELS for c in wl):
            bad()
        if re.search(r"[^aeiou]{6,}", wl):
            bad()
    return v
