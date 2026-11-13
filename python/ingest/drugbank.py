"""DrugBank drugs from the DrugBank Discovery API. Needs DRUGBANK_API_KEY.

Fixes over the Codex version: the import no longer crashes on an undefined `concept_id` call,
and every drug is saved (before, drugs without a `symptoms` field were skipped, which was all of them).
Concept IDs are now issued by the server's concept registry, not here.
"""

import logging
import os

from .common import RateLimiter, attach_root, begin_run, db_name, emit, finish_run, get_json, utc_iso

log = logging.getLogger("ingest.drugbank")

ROOT_ID = os.getenv("DRUGBANK_ROOT_ID", "drugbank:root")

UPSERT = """
UNWIND $rows AS r
MERGE (n:DRUG {id: r.id})
ON CREATE SET n.code = r.id, n.createdAt = $ts
SET n.title = r.title, n.ds = $ds, n.updatedAt = $ts
WITH n
MATCH (p:DRUG {id: $root})
MERGE (p)-[:HAS_CHILD]->(n)
"""


def run(driver, force=False, limit=0):
    api_key = os.getenv("DRUGBANK_API_KEY")
    if not api_key:
        emit("skipped", source="drugbank", reason="DRUGBANK_API_KEY is not set")
        return
    base = os.getenv("DRUGBANK_API_BASE", "https://api.drugbank.com/discovery/v1").rstrip("/")
    release = os.getenv("DRUGBANK_RELEASE", "API")
    dataset = f"DrugBank:{release}"
    per_page = int(os.getenv("DRUGBANK_PER_PAGE", "100"))
    limiter = RateLimiter(int(os.getenv("RATE_LIMIT_RPM", "100")))
    headers = {"Authorization": api_key, "Accept": "application/json"}

    with driver.session(database=db_name()) as sess:
        sess.run("CREATE CONSTRAINT drug_node_id IF NOT EXISTS FOR (n:DRUG) REQUIRE n.id IS UNIQUE")
        sess.run("CREATE CONSTRAINT ingest_uid IF NOT EXISTS FOR (i:Ingest) REQUIRE i.uid IS UNIQUE")
        run_uid = begin_run(sess, "DRUG", dataset, release, force)
        if run_uid is None:
            emit("skipped", source="drugbank", dataset=dataset, reason="Already ingested. Use --force to reload.")
            return
        ts = utc_iso()
        sess.run(
            "MERGE (n:DRUG {id: $id}) ON CREATE SET n.code = $id, n.title = 'DrugBank' SET n.ds = $ds",
            id=ROOT_ID, ds=dataset,
        )
        attach_root(sess, run_uid, "DRUG", "id", ROOT_ID)

        page, saved = 1, 0
        while True:
            data = get_json(f"{base}/drugs", limiter=limiter, headers=headers,
                            params={"per_page": per_page, "page": page})
            items = data if isinstance(data, list) else (data.get("items") or [] if isinstance(data, dict) else [])
            rows = []
            for d in items:
                dbid = d.get("drugbank_id") or d.get("id")
                name = d.get("name") or d.get("generic_name") or d.get("brand_name")
                if dbid:
                    rows.append({"id": dbid, "title": name})
            if limit:
                rows = rows[: max(0, limit - saved)]
            if rows:
                sess.run(UPSERT, rows=rows, root=ROOT_ID, ds=dataset, ts=ts)
                saved += len(rows)
            emit("progress", source="drugbank", message=f"Page {page}: {saved} drugs saved")
            if not items or (limit and saved >= limit):
                break
            page += 1

        emit("done", source="drugbank", **finish_run(sess, run_uid, "DRUG", dataset))
