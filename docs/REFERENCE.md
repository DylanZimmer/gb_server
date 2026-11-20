# gb_server reference

Details behind the overview in [../README.md](../README.md): running and deploying, the API, the command line, settings, data rules, and what has been tested.

---

## 1. Running it

### Local development (no Docker)

Requirements: Node 22.13+. Importing sources also needs Python 3.10+ and a Neo4j 5 database.

```bash
npm install
cp .env.example .env          # set ADMIN_API_KEY to a long random string
npm start                     # http://localhost:3000  (admin page: /admin/)
npm test                      # end-to-end tests, no Neo4j needed
```

On first start, the server loads Codex's demo language packs (`seed/`) and builds packs. Locally, `INGEST_MODE` is `local`: the server runs `python -m ingest` itself, so you need to:

```bash
pip install -r python/requirements.txt
npm run cli -- ingest --sources rxnorm --limit 20
```

### Deployment (Docker Compose and Tailscale on one Linux machine)

```bash
cp .env.example .env               # NEO4J_PASSWORD, ADMIN_API_KEY, source keys, backup remote
docker compose up -d --build       # gb-server, backup
tailscale serve --bg 3000          # HTTPS on the tailnet (see "Access through Tailscale" below)
docker compose exec gb-server node src/cli.js create-user --name "Ana" --role admin
./scripts/run-ingest.sh            # first import; then schedule it with cron
```

Cron example (weekly, Sunday 03:00):

```
0 3 * * 0  /opt/gb_server/scripts/run-ingest.sh >> /var/log/gb-ingest.log 2>&1
```

| Container | Image | Runs | Volumes |
|---|---|---|---|
| gb-server | `./Dockerfile` | always; port 3000 on localhost only | `gb_data` (SQLite + packs) |
| backup | `./backup/Dockerfile` | always; acts every `BACKUP_INTERVAL_HOURS` | reads `gb_data`, writes `gb_backups` |
| ingest | `./python/Dockerfile` | only via `run-ingest.sh` (profile `jobs`) | `gb_dumps` |
| gb-neo4j | `neo4j:5.18.0` | only during imports (profile `jobs`) | `gb_neo4j_data`; ports 7475/7688 on localhost only |

`run-ingest.sh` passes its arguments to the importer: `--sources`, `--limit`, `--force`, `--no-unify`, `--dump /data/dumps`. On Windows Git Bash, set `MSYS_NO_PATHCONV=1` before passing paths like `/data/dumps`.

### Access through Tailscale

The server is reachable only from devices on your tailnet. There is no reverse proxy container: Tailscale runs on the host, and `tailscale serve` terminates HTTPS and forwards to gb-server, which listens on `127.0.0.1:3000` only. Nothing listens on a public port, so the host needs no port forwarding and no domain.

One-time setup:

1. In the Tailscale admin console, under DNS, turn on **MagicDNS** and **HTTPS Certificates**.
2. On the host, install Tailscale and join the tailnet: `sudo tailscale up --hostname codex-server` (choose the name now; it becomes part of the URL the boxes use).
3. In the admin console, turn off **key expiry** for this machine so it stays on the tailnet.
4. Start the stack (`docker compose up -d`), then run `sudo tailscale serve --bg 3000`. `--bg` keeps the setting across reboots.
5. Check it: `tailscale serve status` shows `https://codex-server.<tailnet>.ts.net` → `http://127.0.0.1:3000`. The first request may take a few seconds while the certificate is issued.

Every client, meaning admins, reviewers, translators and each Codex box, must be on the tailnet, and its server address must be `https://codex-server.<tailnet>.ts.net`. Use Tailscale ACLs to limit what this machine can reach and who can reach it. To stop serving: `sudo tailscale serve --https=443 off`.

### Backups and restore

The backup container copies `codex_server.db` (with a consistency check) and the pack files into `gb_backups`. With `BACKUP_REMOTE` set, it also uploads them to any rclone remote: S3-compatible storage, Azure Blob, Backblaze, Google Cloud Storage or SFTP. The remote is configured through `RCLONE_CONFIG_<NAME>_*` variables (see `.env.example`). Neo4j is not backed up, because its contents can be re-imported.

Run a backup by hand:

```bash
docker compose run --rm backup once
```

To restore:
1. `docker compose stop gb-server`
2. Copy the backed-up `codex_server.db` into the `gb_data` volume, replacing the current one.
3. Unpack `packs.tar.gz` into the same volume.
4. `docker compose start gb-server`

### Alerts

Set `ALERT_WEBHOOK_URL`, and a failed job (import, link, auto-translate, pack build) posts `{"text": "..."}` there. Slack, Microsoft Teams incoming webhooks, Discord (`…/slack`) and most monitoring tools accept that. A failed scheduled import is also reported by `run-ingest.sh`.

---

## 2. API

Base path `/v1`. Everything except `/v1/health` needs `Authorization: Bearer <key>`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/health` | anyone | status, Neo4j reachable, counts, open link issues |
| GET | `/packs` | any key | latest version of every pack |
| GET | `/packs/:id` | any key | every version of a pack |
| GET | `/packs/:id/:version` (`latest` ok) | any key | download; `?format=codex` for today's Codex format; supports Range |
| GET | `/packs/:id/:version/manifest` | any key | checksum, size, required core version |
| POST | `/instances/check-in` | instance | `{installed, assignment?}` → install / update / remove / unavailable |
| POST | `/submissions` | translator, instance, reviewer, admin | `{submissions:[{client_id, concept_id or canonical, language, country?, type?, text, note?, submitted_by?}]}` |
| GET | `/submissions` | same | your submissions and review results |
| GET | `/review/queue?language=&type=&status=submitted\|machine` | reviewer, admin | items to review, with the name shipping today |
| POST | `/review/terms/:id` | reviewer, admin | `{action: approve \| reject \| edit, text?, note?}` |
| GET | `/review/terms/:id/history` | reviewer, admin | every change to a term |
| GET | `/concepts?q=` · `/concepts/:id` · `/concepts/lookup?system=&id=` | any key | concept search, detail, outside-ID lookup |
| POST / GET | `/admin/users` | admin | create (key shown once) / list |
| POST / GET | `/admin/instances` | admin | create (key shown once) / list with installed packs and last check-in |
| PATCH | `/admin/principals/:id` | admin | `{revoked?, assignment?, languages?, name?}` |
| POST | `/admin/principals/:id/rotate-key` | admin | new key; the old one stops working |
| GET | `/admin/link-issues?status=&kind=` | admin | uncertain matches |
| POST | `/admin/link-issues/:id` | admin | `{action: assign, concept_id}` · `{action: new}` · `{action: dismiss}` |
| POST | `/admin/ingest` | admin | local mode only: import + link, streamed as JSON lines (409 in Docker) |
| POST | `/admin/link` | admin | assign Concept IDs from what is in Neo4j |
| POST | `/admin/auto-translate` | admin | `{languages?, limit?}` |
| POST | `/admin/packs/build` | admin | rebuild packs now |
| POST | `/admin/pipeline` | admin | everything configured, in the background |
| GET | `/admin/jobs` · `/admin/coverage` · `/admin/audit` · `/admin/settings` | admin | job runs, per-language coverage, audit log, settings |

Instance check-in example:

```http
POST /v1/instances/check-in
{ "installed": { "core": 3, "lang-uk": 7 }, "assignment": { "country": "KE", "languages": ["sw"] } }
```
```json
{ "install": [{ "id": "lang-sw", "version": 1, "sha256": "…", "url": "/v1/packs/lang-sw/1", "codex_url": "/v1/packs/lang-sw/1?format=codex" }],
  "update": [], "remove": ["country-UA", "lang-uk"], "unavailable": ["country-KE"], "next_check_in_seconds": 21600 }
```

---

## 3. Command line

Locally: `npm run cli -- <command>`. In Docker: `docker compose exec gb-server node src/cli.js <command>`.

| Command | Does |
|---|---|
| `create-user --name N --role admin\|reviewer\|translator [--languages uk,ru]` | new account, prints its key once |
| `create-instance --name N [--country UA --languages uk]` | new Codex box, prints its key once |
| `seed` | load the demo language packs |
| `ingest --sources rxnorm [--limit N] [--force]` | local mode only: import, then link |
| `link` · `auto-translate [--languages sw]` · `build-packs` · `coverage` | single steps |
| `after-ingest` | link + auto-translate + build (what `run-ingest.sh` calls) |
| `pipeline` | everything configured |
| `alert --message "…"` | send an alert (used by `run-ingest.sh`) |

---

## 4. Settings

All settings are in [.env.example](../.env.example), with comments. The main ones:

| Setting | Meaning |
|---|---|
| `ADMIN_API_KEY` | bootstrap admin key, for creating the first real accounts |
| `NEO4J_URI`, `NEO4J_PASSWORD` | master Neo4j; empty URI = run without imports |
| `INGEST_MODE` | `local` (server runs Python) or `external` (ingest container; set in the Docker image) |
| `DRUGBANK_API_KEY`, `ICD_CLIENT_ID/SECRET`, `SNOMED_USER_AGENT` | source access; RxNorm needs nothing |
| `RXN_ONLY_RXCUIS` | import only these RxNorm ingredients (a small demo subset) |
| `AUTO_TRANSLATE_PROVIDER` | `none`, `google` (+ `GOOGLE_TRANSLATE_API_KEY`), or `echo` (testing only) |
| `ALLOW_SELF_ASSIGN` | whether boxes may set their own country/languages at check-in |
| `BACKUP_*`, `RCLONE_CONFIG_*` | backup schedule, retention, off-site copy |
| `ALERT_WEBHOOK_URL` | where failure alerts go |

Data files in `config/`:
- `locales.json`: languages, their names and the countries each is used in
- `fallbacks.json`: fallback language chains, shipped to boxes in the core pack
- `synonyms.json`: generic names that mean the same drug, such as paracetamol = acetaminophen. It's a starter list; have a pharmacist review it.

---

## 5. Data rules

**Concept IDs:** `CX-<drug part>-<symptom part>`. Both separators are always present.

| Example | Meaning |
|---|---|
| `CX-RX5640-` | drug, from RxNorm 5640 |
| `CX-GD12-` | drug, generated number |
| `CX--ICDMG26` | symptom only (ICD-11) |
| `CX-RX5640-ICDMG26` | that drug for that symptom |

- The drug part comes from the WHO ID if known, else RxNorm, else a generated number. The symptom part comes from ICD-11, else SNOMED, else a generated number.
- An ID never changes. A drug found again under a new outside ID or a synonym keeps its ID and gains a mapping.
- Generated numbers are never reused.

**Matching during linking**, in order:
1. A known outside ID.
2. The same name or a synonym. If that concept already has a different ID from the same source, it's a **possible duplicate**: a person decides.

**Brands from RxNorm:**
- A brand with exactly one combination parent goes to that combination.
- Otherwise, a brand with exactly one ingredient goes to that ingredient.
- Anything else is an **ambiguous brand**: a person decides.

Both kinds of question appear on the admin page's *Link issues* tab. Until someone decides, the record stays unlinked.

**Translations:**

```
machine ──┐
          ├──► approved  (an older approved name for the same concept/language/country becomes "superseded")
submitted ┘└─► rejected
```

- Reviewers can't review their own submissions.
- Machine names ship until a human-approved one exists; rejected ones never ship.
- Brand names are never machine-translated.

**Packs:**
- `core`: concepts and outside IDs, languages, countries, fallbacks.
- `lang-<code>`: generic names in that language, approved or else machine. Each is also published in Codex's current format (`?format=codex`), which Codex's existing `load_language_pack()` reads.
- `country-<CC>`: approved brand names sold in that country.

A pack gets a new version only when its content changes. Rebuilds happen automatically after approvals (grouped, 5 s delay), auto-translate, link-issue decisions and imports.

---

## 6. Tested so far

- **`npm test`** (3 tests, all pass):
  - demo data → packs → a Ukraine box installs its packs, with checksum, resumable download and Codex-format file
  - translator submission, duplicate detection, permission checks
  - reviewer approval → new pack version → update offered
  - reassignment to Kenya → removal; auto-translate fills Swahili; revoked key refused
  - synonyms; brand rules; link-issue decisions
  - stable Concept IDs
- **Docker, the full stack:**
  - All images build. gb-server serves the API and admin page on `localhost:3000`.
  - Real RxNorm import of ibuprofen, acetaminophen and hydrocodone:
    - "acetaminophen" joined the demo "Paracetamol" concept through the synonym list
    - 80 US brands were attached (Advil → ibuprofen)
    - 7 combination brands (Vicoprofen, Norco, Combogesic…) went to the link-issue queue
  - The backup produced a verified copy. The test stack was removed afterwards.

**Not yet tested:**
- DrugBank, ICD-11 and SNOMED imports (need keys)
- the Google provider (needs a key)
- HTTPS through `tailscale serve` on the real host
- uploading backups to a real remote
- `run-ingest.sh` from cron on a Linux host

---

## 7. Known limits

- **Matching is exact names plus the synonym list.** It doesn't try fuzzy matching or spelling variants beyond that list.
- **Country packs hold only brand names.** No local IDs (DIN, NDC, AIC) or regulatory notes until those sources are added.
- **Demo data starts out approved.** The demo packs are loaded as approved; the Ukrainian demo pack also has Polish rows under `uk`.
- **SQLite means one server.** Node prints an "experimental" warning for its built-in SQLite. Move to Postgres before running more than one server.
- **Restarts interrupt jobs.** A job running during a restart is marked `interrupted` and must be started again.
