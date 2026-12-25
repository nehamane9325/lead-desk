# Incident Report — Lead Desk

## 1. Late-night leads missing from the next morning's summary
- **How I found it:** Inspected `server/lib/digest.js` and compared how the `start` and `end` boundaries of `digestWindow()` are constructed against the production notes (AWS Lambda runs in UTC, while the digest covers IST days).
- **Root cause:** `end` explicitly specified the `+05:30` IST offset (`${ymd}T23:59:59.999+05:30`), whereas `start` omitted the timezone offset (`${ymd}T00:00:00`). On a UTC server, `start` was parsed as `00:00:00Z` (05:30 AM IST), causing all leads created between 12:00 AM and 5:30 AM IST to be excluded.
- **Fix:** Added the explicit `+05:30` offset to `start` (`new Date(`${ymd}T00:00:00+05:30`)`) in `server/lib/digest.js`. Added a regression test in `test/incidents.test.js`.

## 2. "Leads today" counter drops back to zero on the live site
- **How I found it:** Checked `GET /api/stats` and `POST /api/leads` in `server/app.js` alongside the production architecture notes.
- **Root cause:** `leadsToday` and `counterDay` were stored in process memory (`let leadsToday = 0`). On AWS Lambda, multiple concurrent instances handle requests and idle instances are shut down/restarted, causing the in-memory counter to reset to zero or diverge across instances.
- **Fix:** Removed the in-memory counter and updated `GET /api/stats` in `server/app.js` to query the shared SQLite database for the count of leads created within the current IST day. Added a regression test simulating leads inserted outside the current process.

## 3. Leads list takes several seconds to load with a few hundred leads
- **How I found it:** Reviewed `GET /api/leads` in `server/app.js` and noted that each hosted SQLite query incurs ~10 ms of network latency.
- **Root cause:** Classic N+1 query problem. After fetching all leads in one query, the handler looped over every lead and executed up to two additional queries per row (one to look up `owner_name` from `users`, and one to `COUNT(*)` notes). For 400 leads, this triggered ~800 sequential round-trips (~8+ seconds).
- **Fix:** Replaced the per-row queries with a single SQL query using `LEFT JOIN users` and a grouped subquery for `notes_count`. Added a test verifying that `GET /api/leads` executes a constant number of queries regardless of lead count.

## 4. Sales manager can see leads belonging to the Accounts team
- **How I found it:** Checked `server/lib/access.js` and the single-lead/note endpoints (`GET /api/leads/:id`, `POST /api/leads/:id/notes`) in `server/app.js`.
- **Root cause:** `leadScope()` treated `manager` identically to `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] }`), bypassing team isolation. Additionally, `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not enforce `leadScope()`.
- **Fix:** Restricted `manager` in `leadScope()` to `leads.team = ?` with `[user.team]`, and applied `leadScope()` checks to `GET /api/leads/:id` and `POST /api/leads/:id/notes`. Added a test verifying a sales manager cannot list or view accounts team leads.

## 5. Notes on every lead show up empty after the latest database migration
- **How I found it:** Reviewed `server/migrations/003_*.sql` and `GET /api/leads/:id` in `server/app.js`.
- **Root cause:** Migration `003` added the new `content` column (defaulting to `NULL`) and ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because `content` was `NULL` for all existing rows, the condition matched zero rows and existing notes were never backfilled.
- **Fix:** Following the rule not to edit applied migrations (`001`–`003`), added a new migration `server/migrations/004_backfill_notes_content.sql` that runs `UPDATE notes SET content = body WHERE content IS NULL;`. Added a test verifying legacy notes are backfilled and returned.

## 6. Duplicate thank-you messages and duplicate leads in the list
- **How I found it:** Inspected `POST /api/leads` in `server/app.js` and the `leads` table schema, noting that mobile users on slow connections often tap Send multiple times with the same `submission_id`.
- **Root cause:** There was no uniqueness constraint on `submission_id`, and `mailer.send()` was called *before* inserting into the database. Retried/double-tapped requests inserted duplicate rows and sent duplicate emails.
- **Fix:** Added migration `server/migrations/005_unique_submission_id.sql` creating a partial unique index on `leads(submission_id) WHERE submission_id IS NOT NULL`. Updated `POST /api/leads` to insert the lead first, catch `UNIQUE` constraint violations on `submission_id` to return the existing lead ID (`200 OK`) without re-sending the email, and send the thank-you email only after a successful new insert. Added a test verifying idempotency.