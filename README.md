# gb_server — the Codex server

The Codex server collects drug and condition data from outside sources and organizes it under one ID per drug or symptom. It also manages translations and their review. From all of that, it builds small **packs**: one per language and one per country. Each Codex box downloads only the packs for where it's deployed, so a box in Ukraine gets Ukrainian names and Ukrainian brands, and nothing for Kenya.

The boxes only search what they've downloaded. Everything else — fetching sources, combining them, translating and reviewing — happens here.

Details (commands, API, settings, rules, test results) are in [docs/REFERENCE.md](docs/REFERENCE.md).

---

## The big picture

```
 Outside sources                       THE SERVER                                    Codex boxes
 (DrugBank, RxNorm,                                                                  (Ukraine, Kenya, …)
  ICD-11, SNOMED)
       │
       ▼
 ┌──────────┐    ┌─────────┐    ┌──────────────────────────────────────┐   ┌───────────┐
 │  ingest  │──► │  Neo4j  │──► │ gb-server                            │◄──│ tailscale │◄── check in,
 │ (Python) │    │  raw    │    │  1 link:      one ID per drug        │   │ serve     │    download packs,
 └──────────┘    │  source │    │  2 translate: fill gaps by machine   │   │ (HTTPS,   │    send translations
                 │         │    │                                      │   │ host)     │    (tailnet only)
                 │         │    │                                      │   └───────────┘
  runs during    │  data   │    │  3 review:    people approve/reject  │
  imports only   └─────────┘    │  4 package:   build language/country │
                 on only during │               packs                  │──► backup ──► off-site copy
                 imports        └──────────────────────────────────────┘    (nightly)
```

---

## The containers

| Container | Runs | What it does |
|---|---|---|
| **gb-server** | always | The brain. Links data, manages translations and reviews, builds packs, answers the boxes, and hosts the admin page. |
| **backup** | always (acts nightly) | Copies the server's database and packs, and optionally sends them off-site. |
| **ingest** | only during an import | Fetches the outside sources and writes them into Neo4j, then exits. |
| **gb-neo4j** | only during an import | Holds the raw source data while it's being linked. |

Two things run on the host, outside the containers:

- **Tailscale** is the front door. `tailscale serve` gives the server an HTTPS address on the tailnet (`https://<machine>.<tailnet>.ts.net`) and forwards to gb-server on `localhost:3000`. Only devices on the tailnet can reach it; nothing is exposed to the public internet. It is also how boxes are identified: a new box (a tailnet device tagged `tag:codex-box`) enrolls itself at its first sync, and each box's key works only from its own device. See "Box enrollment" in [docs/REFERENCE.md](docs/REFERENCE.md).
- [scripts/run-ingest.sh](scripts/run-ingest.sh), run by a scheduled job: it starts Neo4j, runs ingest, has gb-server link and rebuild, then stops Neo4j.

---

## What happens to the data

1. **Collect.** The ingest container pulls each source into Neo4j and joins the sources where they describe the same thing.
2. **Organize.** gb-server reads Neo4j and gives every drug and symptom one permanent **Concept ID**, then records every outside ID that points to it. Names that mean the same drug are matched through a synonym list (paracetamol = acetaminophen). Anything uncertain, such as a brand that belongs to several ingredients, waits for a person on the admin page instead of being guessed. The result is stored in gb-server's own database (SQLite).
3. **Translate.** Missing names are filled by machine translation and marked as such. Translators, at a box or online, submit better names.
4. **Review.** Reviewers approve or reject submissions on the admin page. Approved human names replace machine ones.
5. **Package.** gb-server builds versioned packs:
   - one **core** pack every box gets
   - one per **language**
   - one per **country** (local brand names)

   A pack only changes version when its content changes.
6. **Deliver.** A box checks in with its country and languages. The server tells it what to download, update or remove, and the box downloads only that.

---

## Where things live in the code

| Folder | Holds |
|---|---|
| `python/` | the ingest container: one importer per source, plus joining and dumping |
| `src/services/` | the server's work: linking, concepts, translations and review, auto-translate, packs, jobs, alerts |
| `src/routes/` | the web API that the boxes, translators, reviewers and admins call |
| `public/admin/` | the admin and review web page |
| `config/` | languages and countries, fallback languages, drug-name synonyms |
| `backup/` | the backup container |
| `scripts/` | the scheduled import script |
| `test/` | end-to-end tests |

---

## Running it

```bash
cp .env.example .env            # fill in passwords, keys and your domain
docker compose up -d --build    # starts gb-server and backup
tailscale serve --bg 3000       # once, on the host: HTTPS on the tailnet
./scripts/run-ingest.sh         # an import; schedule it weekly with cron
```

Then, from any device on the tailnet, open `https://<machine>.<tailnet>.ts.net/admin/` with an admin key. For local development without Docker, use `npm install && npm start`. Full instructions are in [docs/REFERENCE.md](docs/REFERENCE.md).

---

## Where things stand

**Done:**
- all five containers, tested together in Docker
- imports, linking with synonyms and a queue for uncertain matches
- translations, review, machine translation (Google)
- versioned language and country packs
- box check-in and downloads
- boxes enrolling themselves over the tailnet
- accounts and roles, the admin page
- nightly backups, failure alerts

**Not yet tested** (needs your accounts):
- DrugBank, ICD-11 and SNOMED imports
- Google Translate
- HTTPS through `tailscale serve` on the real host, and box enrollment through it
- off-site backup upload

**The Codex boxes' side** is built (see Codex's README, "Connecting to the Codex server"):
- they check in and download, verify, install and remove packs
- they queue translator suggestions and send them at each sync
- they accept pack files by hand when there is no internet

It was tested end to end against this server.

**Still to build:**
- **More sources** for country packs: WHO and national drug registries, for local IDs and regulatory notes.
- **An AI translation provider,** if the team prefers one over Google.
- **Postgres** in place of SQLite, if more than one server is ever needed.

**Decisions needed from the team:**
- licensing for sending SNOMED and DrugBank data to boxes
- what a country pack must contain
- the translation provider and budget
- how often boxes check in
