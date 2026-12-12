# GREAT GENIUS GROUP — CBT EXAMINATION PORTAL
**"Excellence Through Knowledge"**

A complete, professional online Computer-Based Testing (CBT) examination platform with a real
database (SQLite), a server-controlled exam timer, server-side automatic marking, results
management and a full administrator dashboard. Built with Node.js built-in modules only —
**zero npm dependencies** — so it runs anywhere Node.js 22+ is installed.

---

## 1. What is inside

| File | Purpose |
|---|---|
| `server.cjs` | Backend + API + static file server (Node built-ins + `node:sqlite`) |
| `questions.json` | The verified 180-question bank (server-side seed; answers are never sent to candidates) |
| `public/index.html` | The single-page application (welcome, registration, exam engine, results, admin) |
| `start.sh` | Production start script (used by ZCode Sites / any host) |
| `package.json` | Project metadata (no dependencies to install) |
| `render.yaml` | One-click blueprint for deploying to Render (free plan supported) |
| `railway.json` | Configuration for deploying to Railway |

## 2. Run it locally (any machine with Node.js 22 or newer)

```bash
node server.cjs            # serves http://0.0.0.0:3000  (set PORT to change)
```

The SQLite database is created automatically at `$DATA_DIR/ggg_cbt.db`
(defaults to `./data/`). On first boot it seeds all 180 questions and default settings.

### Take the exam on phones (same WiFi)

The server listens on `0.0.0.0`, so phones on the same WiFi can open:

```
http://<computer-ip>:3000        (find the IP with `ipconfig` on Windows / `ifconfig` on Mac/Linux)
```

The whole interface is mobile-first: tested at 375×812 — registration, exam engine
(58px touch targets), refresh-safe timer, submission and result sheet all render with
no horizontal overflow.

## 3. Deploy to the internet (free hosting)

**Render (recommended — free plan works):**

1. Push this repository to your GitHub (see section 8).
2. On [render.com](https://render.com) → **New → Blueprint** → select your repository.
   Render reads `render.yaml` automatically: Node 22, `node server.cjs`, health check on
   `/api/exam-info`.
3. Your exam gets a public URL like `https://great-genius-cbt.onrender.com` — open it on
   any phone or computer and start examining.

> Free-plan note: the SQLite file resets when the service redeploys. Download a database
> backup (admin dashboard → Database Backup) after each exam day, or attach a paid disk.

**Railway:** push to GitHub → [railway.app](https://railway.app) → **New Project → Deploy
from GitHub repo** → select the repository. `railway.json` sets the start command and
health check. Add a persistent volume mounted at `/data` for durable records.

**Any VPS / Node host:** `node server.cjs` behind nginx (or just expose the port), mount a
persistent folder at `$DATA_DIR`.

## 4. The examination

- **Subjects:** Use of English **60 questions**, Physics **40**, Biology **40**, Chemistry **40** — exactly **180 questions**, each with options A–D and one correct answer.
- **Marks:** every subject is normalised to **100 marks** → **total out of 400**.
- **Duration:** **2 hours 30 minutes** (150 minutes, configurable in admin Settings).
- **Coverage:** question bank is mapped across the JAMB UTME syllabus topics and objectives for all four subjects (comprehension/summary/lexis/structure/oral English; measurement→atomic & nuclear physics; cell biology→ecology/genetics; matter→organic/industrial/environmental chemistry). Every numerical answer was recomputed and verified with code before shipping.
- Questions are original and academically verified — they are **not** labelled or represented as official JAMB past questions.

## 5. Security model (all enforced on the server)

- Candidate timer runs from the **server start timestamp** — refreshing the page cannot restart it; progress and remaining time are restored automatically.
- **Answers and explanations are never sent to the browser** before submission; marking happens server-side.
- **Duplicate attempts are blocked** per Gmail address (one examination attempt per Gmail).
- Administrator code is stored as a **salted SHA-256 hash** and validated only on the server (never in frontend JavaScript or API responses). Login is rate-limited (5 wrong attempts → 5-minute lock).
- All `/api/admin/*` endpoints require a bearer session token.

## 6. Administrator dashboard

Open the site and click **Administrator** (top-right) → login code: **`ADMIN123`**
(**change it in Settings immediately after your first login**)

- Overview: registered / completed / not-completed counts, average per subject, highest & lowest scores, question-bank status.
- Candidates: search, filter by status and score range, view any result, delete records with confirmation, export results to **CSV and Excel**, download **full database backup** (.db) and restore it.
- Question bank: view all 180 questions with answers & explanations, edit, add, remove, or reset to the original verified bank.
- Settings: examination title & date, duration, candidate instructions, **publish / close** the examination, control result visibility, control answer review and explanations, and **change the administrator code**.

## 7. Verified end-to-end

An automated 34-check suite runs the full lifecycle against the real server: registration
validation, duplicate blocking, 180-question delivery with zero answer leakage, answer
saving, server-side marking (a perfect run scores exactly **400/400**), double-submit
blocking, admin authentication and exports, and hard-kill restart persistence for
in-progress sessions, saved answers and published results.

## 8. Live deployment

This portal is deployed and live at:

**https://great-genius-cbt-jgte.zai-ai.site**

## 9. Push this repository to your GitHub

```bash
cd great-genius-cbt-repo
git init -b main
git add -A
git commit -m "GREAT GENIUS GROUP CBT Examination Portal v1.0"

# create an empty repository named great-genius-cbt on github.com first, then:
git remote add origin https://github.com/<your-username>/great-genius-cbt.git
git push -u origin main
```
