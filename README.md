# ShiftHub — Updated 31 December 2026 (FINAL v27)
Verification system + Admin Panel + all bug fixes + admin creation via
environment variables (no Render shell needed). If this line is at the top,
you have the latest code.

# ShiftHub
# ShiftHub
# ShiftHub

## Verification System + Admin Panel

ShiftHub now has identity/business verification on top of email verification,
plus an admin panel at `#/admin`.

**How verification works**
- Students upload a student ID card or enrollment proof (no CNIC needed,
  roll number optional) from their dashboard to get a ✓ Verified Student badge.
- Employers upload 2–5 business photos (shop front/board, inside,
  counter/menu) from their dashboard to get a ✓ Verified Employer badge.
  Registration number and extra documents are optional (no CNIC needed),
  because many small businesses are not registered.
- Employers can post jobs before verification, but students clearly see a
  **⚠ Not Verified Employer** badge on those jobs (job list, recommendations
  and job detail page, with a safety warning). Verified employers show
  **✓ Verified Employer**.
- Photos are compressed in the browser before upload (max 1280px, JPEG
  quality ~75%) and compressed again on the server, so Cloudinary storage
  stays small.
- Verification files are private: each user gets their own Cloudinary folder
  (`shifthub/verification/employer_<id>/business-photos/`, etc.), uploads use
  Cloudinary authenticated delivery, and only the owner and admins can fetch
  a file, through a short-lived signed URL. Without Cloudinary, files are
  kept in `private_uploads/` (not web-accessible) and streamed only to the
  owner/admin.

**Admin panel** (`#/admin`, admin role only, enforced on the backend)
- Stats, verification queue (business-photo gallery, approve / reject with
  reason), user management (search, suspend/reactivate, manual verify),
  job management (close/reopen/delete), applications list, and an audit log
  of every admin action.

**Create your admin account** (admins cannot register from the website):

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='your-strong-password' \
ADMIN_NAME='Your Name' python scripts/create_admin.py
```

On Render, run the same command in the backend service Shell. Then log in
and open **Admin Panel** from the top menu. Existing databases gain the new
columns/tables automatically on startup.

## Security / bug-fix notes (backend audit)
- Production refuses to start without a strong `SECRET_KEY` (Render generates one via `render.yaml`); all-whitespace, whitespace-padded, repeated-character, or under-16-non-space-character secrets are refused too. `GET /health` reports honest config booleans (database type/tables, secret strength, email/Cloudinary/AI configured) plus warnings in every environment — `config_ok` is false until they all pass; secret values are never shown.
- Resumes and verification files are private Cloudinary assets (authenticated delivery, unguessable ids); API responses contain short-lived signed URLs only.
- Verify/reset tokens are stored hashed; verify links expire in 24h, reset links in 30 min; password reset revokes existing JWTs.
- Rate limits: AI chat 20/hr/IP, register 10/hr, forgot/resend 5/hr, job draft 20/hr/user, recommendations 30/hr/user.
- Job creation accepts `client_request_id` (idempotency key) so double-clicks/retries return the same job.
- `GET /api/notifications/unread-count` returns `{"unread_count": n}`.
- Existing databases are upgraded automatically on startup (new columns/indexes, duplicate cleanup).

**No shell? (Render free plan)** Set `ADMIN_EMAIL`, `ADMIN_PASSWORD` and
`ADMIN_NAME` in the Render dashboard under Environment, deploy/restart once,
and the admin account is created automatically on startup. Log in, then
**remove `ADMIN_PASSWORD`** from the environment — while it stays set, every
restart resets the admin password to that value. This env-seeded account is
the **primary admin** (`users.is_primary_admin`, exactly one — seeding a
different `ADMIN_EMAIL` moves the flag); admins created in the panel or via
`scripts/create_admin.py` are never primary.

- Resumes are served only through authenticated endpoints: an employer can open a resume only for students who applied to their own jobs; no storage link is ever sent to the browser.
- Second audit fixes: verified badge is removed if name/company changes after verification; rate limits key on the real client IP behind Render's proxy (`--forwarded-allow-ips='*'`) with per-user limits on resume/verification/job/message endpoints and a login limit; verification requests stay non-actionable (`uploading`) until files are stored; admin approve/reject is one transaction; uploads/AI parsing run off the event loop; resume extraction is capped (20 pages / 50k chars / DOCX uncompressed size, real-DOCX sniffing); admin seeding revokes old sessions/links; the public `/uploads` mount is removed (legacy local resumes are served only via the guarded endpoint); passwords need 8+ characters; forgot-password has a per-email cooldown and reset tokens are single-use; auto-shortlist never demotes; `/docs` is disabled outside development; secret-key guard fails closed unless `APP_ENV=development`; CORS never falls back to `*`.
- Third audit fixes: IP rate limits key on the rightmost `X-Forwarded-For` entry (the one Render appends; the leftmost is client-spoofable, so `--forwarded-allow-ips` is no longer used); `APP_ENV` defaults to `production` (fail-closed — **local development must set `APP_ENV=development` explicitly**, which also enables `/docs` and allows the default secret); legacy NULL profile/job fields are coalesced at startup and coerced in response schemas; stale `uploading` verification requests can be cancelled after 10 minutes and admin override cancels in-flight uploads; apply is rate-limited (60/hr/user); auto-shortlist promotes conditionally and caps its applicant load; profile edits only recompute match scores when match-relevant fields change; request bodies over ~12MB are rejected (413, via Content-Length); login attempts are claimed atomically before password verification (parallel guesses can't exceed the cap) with a 60/hr/IP limit; identical-job dedupe only matches active jobs.

## Job approval + city validation (21 Dec 2026)
- New jobs start as **pending** and are hidden from students/home until an
  admin publishes them in Admin Panel → Jobs (Pending approval tab).
  Admin can reject with a reason; the employer sees the status/reason and
  gets a notification either way. Jobs posted before this update stay live.
- City fields (register, profile, post job) must be a real Pakistani city;
  spelling is normalized (sahiwal -> Sahiwal) with "Did you mean" hints.
- Job address is checked for random-letter gibberish.
- Home page shows the latest real published jobs and real counts.
