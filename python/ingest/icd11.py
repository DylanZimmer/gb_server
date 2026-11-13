"""ICD-11 chapter 21 (symptoms and signs) from the WHO ICD API. Needs ICD_CLIENT_ID and ICD_CLIENT_SECRET."""

import logging
import os
from collections import deque

import requests

from .common import RateLimiter, attach_root, begin_run, db_name, emit, finish_run, get_json, utc_iso

log = logging.getLogger("ingest.icd11")

TOKEN_URL = "https://icdaccessmanagement.who.int/connect/token"

UPSERT = """
MERGE (n:ICD {id: $id})
ON CREATE SET n.createdAt = $ts
SET n.code = $code, n.title = $title, n.ds = $ds, n.updatedAt = $ts
"""


def _title(value):
    return value.get("@value") if isinstance(value, dict) else value


def _https(url):
    return "https://" + url[len("http://"):] if url.startswith("http://") else url


def run(driver, force=False, limit=0):
    client_id = os.getenv("ICD_CLIENT_ID")
    client_secret = os.getenv("ICD_CLIENT_SECRET")
    if not client_id or not client_secret:
        emit("skipped", source="icd11", reason="ICD_CLIENT_ID / ICD_CLIENT_SECRET are not set")
        return
    release = os.getenv("ICD_RELEASE_ID", "2024-01")
    dataset = f"ICD11-21:{release}"
    limiter = RateLimiter(int(os.getenv("ICD_RATE_LIMIT_RPM", "200")))
    token = {"value": None}

    def refresh_token():
        limiter.wait()
        r = requests.post(TOKEN_URL, data={"grant_type": "client_credentials", "scope": "icdapi_access"},
                          auth=(client_id, client_secret), timeout=30)
        r.raise_for_status()
        token["value"] = r.json()["access_token"]

    def headers():
        return {"Authorization": f"Bearer {token['value']}", "Accept": "application/json",
                "API-Version": "v2", "Accept-Language": "en"}

    def icd_get(url, params=None):
        # Tokens last about an hour; a 401 fetches a new one and retries.
        return get_json(_https(url), limiter=limiter, headers=headers, params=params, on_unauthorized=refresh_token)

    refresh_token()
    root = icd_get(f"https://id.who.int/icd/release/11/{release}/mms")
    chapter_id = None
    for child_url in root.get("child", []):
        child = icd_get(child_url, params={"properties": "code,title"})
        code = child.get("code") or child.get("theCode") or ""
        if code == "21" or "Symptoms, signs" in str(_title(child.get("title"))):
            chapter_id = child_url
            break
    if not chapter_id:
        emit("error", source="icd11", message="Could not find ICD-11 chapter 21")
        return

    with driver.session(database=db_name()) as sess:
        sess.run("CREATE CONSTRAINT icd_node_id IF NOT EXISTS FOR (n:ICD) REQUIRE n.id IS UNIQUE")
        run_uid = begin_run(sess, "ICD", dataset, release, force)
        if run_uid is None:
            emit("skipped", source="icd11", dataset=dataset, reason="Already ingested. Use --force to reload.")
            return
        ts = utc_iso()

        queue = deque([(chapter_id, None)])
        visited = set()
        while queue:
            if limit and len(visited) >= limit:
                break
            node_id, parent = queue.popleft()
            if node_id in visited:
                continue
            visited.add(node_id)
            if len(visited) % 50 == 0:
                emit("progress", source="icd11", message=f"{len(visited)} entities, {len(queue)} queued")
            try:
                full = icd_get(node_id)
                sess.run(UPSERT, id=node_id, code=full.get("code") or full.get("theCode"),
                         title=_title(full.get("title")), ds=dataset, ts=ts)
                if parent:
                    sess.run("MATCH (p:ICD {id: $p}), (c:ICD {id: $c}) MERGE (p)-[:HAS_CHILD]->(c)",
                             p=parent, c=node_id)
                else:
                    attach_root(sess, run_uid, "ICD", "id", node_id)
                for child_url in full.get("child", []) or []:
                    if child_url not in visited:
                        queue.append((child_url, node_id))
            except Exception as exc:
                log.warning("Failed ICD entity %s: %s", node_id, exc)

        emit("done", source="icd11", **finish_run(sess, run_uid, "ICD", dataset))
