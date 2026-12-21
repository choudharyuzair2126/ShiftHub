# ShiftHub — Updated 21 December 2026 (FINAL)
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
- Production refuses to start without a strong `SECRET_KEY` (Render generates one via `render.yaml`).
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
restart resets the admin password to that value.
