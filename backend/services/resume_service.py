import io
import re
import zipfile

from pypdf import PdfReader
import docx

MAX_PAGES = 20
MAX_TEXT_CHARS = 50_000
MAX_DOCX_UNCOMPRESSED = 50 * 1024 * 1024


def extract_text_from_file(file_bytes: bytes, filename: str) -> str:
    """Extract plain text from PDF/DOCX with hard caps (pages, uncompressed
    size, extracted characters) so a crafted file can't blow up memory/CPU."""
    parts = []
    total = 0

    def add(chunk: str) -> bool:
        nonlocal total
        if not chunk:
            return True
        parts.append(chunk)
        total += len(chunk)
        return total < MAX_TEXT_CHARS

    try:
        if filename.lower().endswith(".pdf"):
            reader = PdfReader(io.BytesIO(file_bytes))
            for page in reader.pages[:MAX_PAGES]:
                try:
                    page_text = page.extract_text()
                except Exception:
                    page_text = None
                if page_text and not add(page_text + "\n"):
                    break
        elif filename.lower().endswith(".docx"):
            with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
                if sum(i.file_size for i in zf.infolist()) > MAX_DOCX_UNCOMPRESSED:
                    return ""
            doc = docx.Document(io.BytesIO(file_bytes))
            for para in doc.paragraphs:
                if not add(para.text + "\n"):
                    break
    except Exception as e:
        print(f"❌ Error extracting text from {filename}: {e}")

    text = "".join(parts)[:MAX_TEXT_CHARS]
    text = text.replace(r"\(", "(").replace(r"\)", ")")
    text = re.sub(r'\n{3,}', '\n\n', text)
    text = re.sub(r'[ \t]{2,}', ' ', text)
    return text.strip()
