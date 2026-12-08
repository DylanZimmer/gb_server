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

The tailnet is also how boxes are identified. `tailscale serve` passes on the caller's tailnet IP (it overwrites `X-Forwarded-For`, so a caller can't fake it), and gb-server asks the host's Tailscale which device has that IP. Boxes are tailnet devices tagged `tag:codex-box`; the server is tagged `tag:gb-server`.

**1. Tailnet policy** (admin console → Access controls). Add the two tags and the rules below. Merge them into the policy you already have; don't replace it. If the policy still has the default "everyone can reach everything" rule, boxes can reach every device on the tailnet until you narrow that rule.

```jsonc
{
  "tagOwners": {
    "tag:gb-server": ["autogroup:admin"],
    "tag:codex-box": ["autogroup:admin"],
  },
  "grants": [
    // Boxes reach the server over HTTPS, and nothing else.
    { "src": ["tag:codex-box"], "dst": ["tag:gb-server"], "ip": ["tcp:443"] },
    // People on the tailnet (admins, reviewers, translators) reach the admin page.
    { "src": ["autogroup:member"], "dst": ["tag:gb-server"], "ip": ["tcp:443"] },
  ],
}
```

Tagged devices don't expire, so boxes in the field and the server stay on the tailnet.

**2. The server host** (once):

1. In the admin console, under DNS, turn on **MagicDNS** and **HTTPS Certificates**.
2. Install Tailscale and join, tagged: `sudo tailscale up --hostname codex-server --advertise-tags=tag:gb-server`. The hostname becomes part of the URL the boxes use.
3. Start the stack (`docker compose up -d`), then run `sudo tailscale serve --bg 3000`. `--bg` keeps the setting across reboots.
4. Check it: `tailscale serve status` shows `https://codex-server.<tailnet>.ts.net` → `http://127.0.0.1:3000`. The first request may take a few seconds while the certificate is issued.

docker-compose.yml mounts the host's `/var/run/tailscale/tailscaled.sock` into gb-server, which runs as a non-root user and so gets read-only access (enough for whois). It also gives the compose network a fixed gateway (`172.31.250.1`), which is where `tailscale serve`'s requests arrive from; `TAILSCALE_SERVE_FROM` must match it. Only requests from that address may name the caller.

To stop serving: `sudo tailscale serve --https=443 off`.

**3. Auth keys for boxes** (admin console → Settings → Keys → Generate auth key): **Pre-approved**, **Tags: `tag:codex-box`**. Use a one-off key per box, or a reusable key with a short expiry for a batch. Don't put auth keys in images or repositories.

### Box enrollment

A box ships with gb_server_frontend installed and **no key**. It enrolls itself the first time it syncs.

Preparing a box (before it ships):

1. Join the tailnet with a `tag:codex-box` auth key: `sudo tailscale up --auth-key=<key> --hostname <box name>`. Do this while imaging, not on arrival: the auth key is then never on the shipped box, and an auth key's expiry no longer matters once the device has joined.
2. In gb_server_frontend's `.env`: `GB_SERVER_URL=https://codex-server.<tailnet>.ts.net`, `BOX_COUNTRY`, `BOX_LANGUAGES`. Leave `BOX_KEY` empty.
3. Make the box's shared key for its apps: `sudo gb_server_frontend/scripts/setup-box.sh <user>` (writes `SYNC_TOKEN` to `/opt/gb-box/box.env`; required by every app on the box, unrelated to `BOX_KEY`, and never leaves the box).

What happens at the first sync:

1. The box calls `POST /v1/instances/enroll` with no key, sending its country and languages.
2. The server takes the caller's tailnet IP from `tailscale serve`, asks Tailscale which device it is, and checks that the device is tagged `ENROLL_TAG`. Requests that didn't come through `tailscale serve`, or from an untagged device, are refused (and logged in the audit log).
3. The server creates the box's instance (`i_…`, named after the device), ties it to the device's Tailscale node ID, and returns a key. An alert goes out for every new box.
4. The box keeps the key in `data/box.json` and syncs as usual.

Rules:

- **One instance per tailnet device.** If a device that already has an instance enrolls again (the box lost `data/box.json`), it gets a new key for its existing instance, which keeps its ID and history. A revoked instance can't enroll again.
- **A key works only from its own device.** At each check-in the server compares the calling device with the one the instance is tied to and refuses a key used from another device (with an alert). A box added by hand on the admin page is tied to the first device it checks in from.
- **A rebuilt box** that rejoined the tailnet as a new device: press **Unlink** next to it on the Instances page; it is tied to its new device at its next check-in.
- **To stop all self-enrollment** (e.g. an auth key leaked): set `AUTO_ENROLL=false` and restart. Boxes that already have keys keep working. Remove the unwanted device in the Tailscale admin console and revoke its instance.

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
| POST | `/instances/enroll` | no key; tailnet devices tagged `ENROLL_TAG` only | `{assignment?}` → `{instance, api_key, created}` (see "Box enrollment") |
| POST | `/instances/check-in` | instance | `{apps: {codex: {version?, installed, settings?}}, assignment?}` → per app: install / update / remove / unavailable (see "Instance check-in" below). The old `{installed}` body still works. Refused (403) when the key is used from a different tailnet device than its own |
| POST | `/instances/report` | instance | after each sync round: `{round_id, trigger, started_at, finished_at, apps: {codex: {status: ok\|partial\|failed\|skipped, changes, errors, detail}}}` |
| POST | `/submissions` | translator, instance, reviewer, admin | `{submissions:[{client_id, concept_id or canonical, language, country?, type?, text, note?, submitted_by?}]}` |
| GET | `/submissions` | same | your submissions and review results |
| GET | `/review/queue?language=&type=&status=submitted\|machine` | reviewer, admin | items to review, with the name shipping today |
| POST | `/review/terms/:id` | reviewer, admin | `{action: approve \| reject \| edit, text?, note?}` |
| GET | `/review/terms/:id/history` | reviewer, admin | every change to a term |
| GET | `/concepts?q=` · `/concepts/:id` · `/concepts/lookup?system=&id=` | any key | concept search, detail, outside-ID lookup |
| POST / GET | `/admin/users` | admin | create (key shown once) / list |
| POST / GET | `/admin/instances` | admin | create (key shown once) / list with each app's inventory, last check-in, last sync report per app (`last_sync`) and when it was last fully up to date (`last_ok_at`) |
| GET | `/admin/instances/:id/reports?app=&limit=` | admin | a box's sync history, newest first |
| PATCH | `/admin/principals/:id` | admin | `{revoked?, assignment?, languages?, name?, tailnet?: null}`; `tailnet: null` unlinks a box from its tailnet device |
| POST | `/admin/principals/:id/rotate-key` | admin | new key; the old one stops working |
| GET | `/admin/link-issues?status=&kind=` | admin | uncertain matches |
| POST | `/admin/link-issues/:id` | admin | `{action: assign, concept_id}` · `{action: new}` · `{action: dismiss}` |
| POST | `/admin/ingest` | admin | local mode only: import + link, streamed as JSON lines (409 in Docker) |
| POST | `/admin/link` | admin | assign Concept IDs from what is in Neo4j |
| POST | `/admin/auto-translate` | admin | `{languages?, limit?}` |
| POST | `/admin/packs/build` | admin | rebuild packs now |
| POST | `/admin/pipeline` | admin | everything configured, in the background |
| GET | `/admin/jobs` · `/admin/coverage` · `/admin/audit` · `/admin/settings` | admin | job runs, per-language coverage, audit log, settings |

### Instance check-in

A box checks in once per sync round with what each of its apps has. The server works out, per app, the
gap between what the box should have and what it has. For Codex: core, a language pack per assigned
language and the assigned country's pack, each at its latest version.

```http
POST /v1/instances/check-in
{ "apps": { "codex": { "version": "1.0.0", "installed": {
    "core":       { "version": 3, "content_hash": "…", "intact": null },
    "lang-uk":    { "version": 7, "content_hash": "…", "intact": true },
    "country-UA": { "version": 2, "content_hash": "…", "intact": false },
    "lang-ru":    4 },
    "settings": { "languages": ["uk"] } } },
  "assignment": { "country": "UA", "languages": ["uk"] } }
```
```json
{ "assignment": { "country": "UA", "languages": ["uk"] }, "next_check_in_seconds": 21600,
  "apps": { "codex": {
    "install": [],
    "update": [{ "id": "lang-uk", "version": 9, "from_version": 7, "reason": "newer_version", "position": 1,
                 "content_hash": "…", "file": { "url": "/v1/packs/lang-uk/9?format=codex", "sha256": "…" } },
               { "id": "country-UA", "version": 2, "from_version": 2, "reason": "damaged", "position": 2, "file": { … } }],
    "remove": ["lang-ru"], "unavailable": [] } } }
```

An app's `settings` are what was chosen for it on the box's page; they apply to that app only and are
kept with its inventory. Each app defines its own in `src/services/apps.js`. Codex has one:
`languages`, 0-10 language codes; when sent, Codex gets those language packs instead of the
assignment's languages (core and the country pack are unchanged). Left out, the assignment decides.

An installed pack is updated when:

| reason | when |
|---|---|
| `newer_version` | the server has a newer version |
| `version_differs` | the box has a version that isn't the server's latest, e.g. a higher one after the server was restored from a backup; the server's version wins |
| `content_differs` | same version number, different `content_hash` |
| `damaged` | the app reports its copy is no longer intact |

Missing packs are in `install` (reason `missing`). Install items in `position` order (core first). `file` is
the file to download for that app (for Codex, its own format for language packs), with the checksum to verify.
Only the apps in the request are planned for. A pack only gets a new version when its content changes
(approved translations, imports, machine translation, linking decisions); the whole pack is replaced.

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
| `ALLOW_SELF_ASSIGN` | whether boxes may set their own country/languages at check-in and enrollment |
| `AUTO_ENROLL` | `true` (default): a box with no key may enroll itself from a tailnet device tagged `ENROLL_TAG` |
| `ENROLL_TAG` | the tag a box's tailnet device must carry to enroll (default `tag:codex-box`) |
| `TAILSCALE_WHOIS` | how the server asks Tailscale who is calling: `socket` (default on Linux), `cli` (default on Windows), `off` |
| `TAILSCALED_SOCKET`, `TAILSCALE_BIN` | tailscaled's socket (default `/var/run/tailscale/tailscaled.sock`) and the CLI for `cli` mode |
| `TAILSCALE_SERVE_FROM` | addresses `tailscale serve` connects from; only these may name the caller (default `127.0.0.1,::1`; set in docker-compose.yml) |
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
- HTTPS through `tailscale serve` on the real host, and box enrollment through it (tested with Tailscale stubbed; whois tested against a real tailnet with the CLI, not the socket)
- uploading backups to a real remote
- `run-ingest.sh` from cron on a Linux host

---

## 7. Known limits

- **Matching is exact names plus the synonym list.** It doesn't try fuzzy matching or spelling variants beyond that list.
- **Country packs hold only brand names.** No local IDs (DIN, NDC, AIC) or regulatory notes until those sources are added.
- **Demo data starts out approved.** The demo packs are loaded as approved; the Ukrainian demo pack also has Polish rows under `uk`.
- **SQLite means one server.** Node prints an "experimental" warning for its built-in SQLite. Move to Postgres before running more than one server.
- **Restarts interrupt jobs.** A job running during a restart is marked `interrupted` and must be started again.
