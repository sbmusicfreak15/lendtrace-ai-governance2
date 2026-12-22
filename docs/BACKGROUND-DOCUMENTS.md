# Documents prepared in the background

PDF reports and complaint evidence packages are built after the request has been answered, so nobody waits on an open connection and a slow document cannot run into the time limit of a page request.

## How it works

1. **Ask.** `POST /api/data?op=document` with `{ kind, subject, params }`. The server checks the role, stores a job and answers `202` at once.
2. **Prepare.** The same function instance builds the file straight after answering (`waitUntil`). The file is encrypted with AES-256-GCM and stored in Postgres.
3. **Wait.** The page checks `GET ?op=document&id=…` every one to five seconds, for up to two minutes. After that the document waits under Reports & Examinations > **Documents**.
4. **Fetch.** `GET ?op=document-file&id=…&part=0`. Files are sent in parts of 3 MB, because a Vercel function can answer with 4.5 MB at most. The browser joins the parts and compares the SHA-256 with the one the server recorded.
5. **Expire.** After 24 hours, or 1 hour for demo visitors, the file is refused. The daily job then deletes it.

The operations live in `api/data.js` because the hosting plan allows twelve functions. The code is in `server/documents/`.

## If preparation is cut short

Only daily cron jobs are available, so a cron is not the main path. There are three ways a job gets done:

| Situation | What picks the job up |
|---|---|
| Normal | The instance that answered the request |
| That instance was stopped, and the person is still waiting | Their next status check, after 3 seconds if the job was never started or 90 seconds if it was |
| Nobody is waiting | The daily `worker` job (`document-queue` in `server/jobs/registry.js`), a few per institution and run |

A job is locked for 90 seconds while it is being built, so two workers never build it at the same time. If a worker is replaced and finishes late, its result is dropped. After three attempts the job is marked failed. Final failures count towards the "server errors" alert as the component `documents`.

In the third case the person may wait up to a day. The 24 hours count from the request, so little time may be left to fetch the file, and a demo request more than an hour old has expired. The person can always ask again.

## Who may have a document

Permission is checked when the document is requested, again when it is built, and again when it is fetched.

- Reports follow the same table as the Reports page. An external examiner gets only reports in a package shared with them, and loses them when the package is withdrawn.
- Evidence packages need complaint access, borrower detail and the export permission.
- What is in the file follows the same rules as the pages, because both start from `server/roleState.js`. For roles without access to protected monitoring data, group names are masked in evidence packages, and a fair lending report says "Not shown" instead of figures for a selection that could single out an applicant.
- Only the person who asked can see or fetch the document, and only in the role they asked in. A compliance officer's file holds monitoring data that another role may not see, so changing role means asking again.
- Someone whose access was removed cannot fetch anything, because they cannot have a session.

Each download is recorded with the person, role and time in `lt.document_downloads`, which the application cannot change or delete outside the retention purge (760 days for staff, illustrative; 1 day for demo visitors).

## Database

`db/migrations/013_documents.sql`, role `lt_docs`. The role reaches three tables (jobs, files, downloads) inside one institution at a time and nothing else. It cannot delete, change who asked for a document, or restart a finished job. No new environment variables are needed.

## Limits

- Five documents in preparation per person, ten requests a minute per session, 20 MB per file.
- The server builds from its own records, which include every recorded action. This is the only way to get a PDF of a report or an evidence package. A report's figures as CSV, and the one-page decision reconstruction of an application, still download directly from the page.
- Files are kept in Postgres. For many large files, object storage with short-lived links would be the next step.
- `waitUntil` has been tested locally, where the process simply keeps running. How Vercel behaves when it stops an instance has not been observed; the two fallbacks were tested directly.
