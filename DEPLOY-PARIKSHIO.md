# Parikshio deployment and verification

Use the existing Render API service and Vercel frontend. The uploaded .env and its credentials are excluded from this source package. Keep credentials out of Git. Rotate shared credentials in their respective providers and update the matching hosting settings. Changing JWT_SECRET will sign users out.

## Render API

1. Deploy this folder as the root of the existing Node Web Service. Use Node 22 or 24. Install using `npm ci --include=dev` and start using `npm start` for API_ONLY=1. The included render.yaml also builds the UI for installations where the API and UI share a host.
2. In Render Environment set the variables below. Retain the other private integrations described in .env.example. Remove any stale GEMINI_MODEL or GEMINI_MODELS overrides to use discovery.
3. Deploy during a break between exams. Check /healthz and /api/health. If MongoDB cannot load at startup, confirm Atlas network access and database credentials before restarting. Keep one API instance because live exam state is held in memory and mirrored to MongoDB.

| Variable | Render value |
|---|---|
| APP_URL | https://www.parikshio.tech |
| ALLOWED_ORIGINS | https://www.parikshio.tech,https://parikshio.tech,https://parikshio.vercel.app |
| API_ONLY | 1 |
| MONGODB_URI | Private MongoDB connection string with the intended database name |
| REDIS_URL | Private Redis connection string |
| JWT_SECRET | Private random secret, 32 characters minimum |
| GEMINI_API_KEY | Private key for generation and grading |
| AI_AUTO_GRADE | true |
| OFFLINE_SYNC_GRACE_MS | 45000 |
| FIREBASE_PROJECT_ID | Same project as the frontend |

## Vercel frontend

Set NEXT_PUBLIC_API_URL to https://parikshio.onrender.com without a trailing /api. Leave it blank only for a local or combined server. Set NEXT_PUBLIC_SITE_URL to https://www.parikshio.tech and copy the four NEXT_PUBLIC_FIREBASE_* values into Vercel. Rebuild after changing public variables. Keep all server secrets on Render. For Classroom and email, retain the provider configuration in README.md.

## Check after rollout

- Open a faculty session and press **Test AI**. It sends one synthetic example through /api/grading/evaluate and displays the model and score. It uses Gemini quota. Alternatively run `npm run check:ai` in the API environment.
- If generation fails, check the provider error on Render. Check key permissions for 401/403, model availability for 404, quota for 429 and network or service availability for timeouts. A working local request cannot establish the API host's key, quota or region access.
- Submit a paraphrased written answer from a test student. Exact key matches can skip AI. Strong clause matches can earn full marks locally if AI is off or unavailable. Partial matches still need judgement. Review disputed grades manually.
- Check a submission after an API restart in staging. Production refuses to run without MongoDB. JSON receipts wait for tracked writes. During outages the service returns 503 and student devices can queue answers. Unconfirmed work can be lost if the process and client both disappear.
- The timer still stops input at zero. Automatic reveal can take another 46.5 seconds with default settings. Late offline submissions are timed by server receipt. The server cannot prove exactly when an offline answer was written. For strict timed exams set OFFLINE_SYNC_GRACE_MS to 0. A manual reveal can put delayed submissions into faculty review. Closed exams, stale timer instances and expired windows can still reject delivery. Keep the session open until delivery completes.

## Verification scope

Local production-mode API checks used a separate MongoDB database, test accounts and an actual Gemini request. Local tests also covered grading, paper generation, analytics, auto-submit, reconnects, duplicate delivery, and restart persistence. The public homepage and Render health endpoints were checked separately. No live exams or production accounts were edited. Live hosting settings, completed Google consent, Classroom publishing, owner email delivery, translation and all real upload formats require separate deployment checks.

## Paper import and key review

Run npm ci after updating the source. Deploy both services. Keep the existing server-side GEMINI_API_KEY for AI suggestions. No new environment variable is needed for this update.

1. Run npm run verify:extraction for a local regression check. Upload a test paper and compare its question count, answer choices and points against the original. Check estimated points manually. English OCR may misread faint marks and underlines.
2. Open Question bank or an imported paper and select Review keys. The server checks complete saved text for matching questions. With Gemini enabled it sends unresolved prompts and options for suggestions in batches of up to 12. Older imports with truncated text may need the original paper for comparison.
3. Check each proposed answer, edit if needed, select Approve answer and press Save approved. Resolve MCQ and true/false keys before pushing. A student can submit a blank without a key. The submitted answer waits for teacher review or an approved key. Check regraded scores before publishing.
4. For old imports, review stored marks separately. Reimporting creates another paper. Keep the original if it has linked submissions.
