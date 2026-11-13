"""SNOMED CT clinical findings from a Snowstorm server, walked breadth-first from the root concept.

The public Snowstorm browser blocks clients without a User-Agent, so SNOMED_USER_AGENT is required.
(The Codex version hardcoded a personal email address here.) SNOMED CT is licensed per country:
check the licence before shipping SNOMED-derived data to instances.
"""

import logging
import os
from collections import deque

from .common import RateLimiter, attach_root, begin_run, db_name, emit, finish_run, get_json, utc_iso

log = logging.getLogger("ingest.snomed")

UPSERT = """
MERGE (n:SNOMED {id: $id})
ON CREATE SET n.code = $id, n.createdAt = $ts
SET n.title = $title, n.ds = $ds, n.updatedAt = $ts
"""


def _term(node):
    return (node.get("pt") or {}).get("term") or (node.get("fsn") or {}).get("term") or node.get("term")


def run(driver, force=False, limit=0):
    user_agent = os.getenv("SNOMED_USER_AGENT")
    if not user_agent:
        emit("skipped", source="snomed",
             reason="SNOMED_USER_AGENT is not set (a contact the Snowstorm operators can reach)")
        return
    base = os.getenv("SNOWSTORM_BASE", "https://browser.ihtsdotools.org/snowstorm/snomed-ct").rstrip("/")
    branch = os.getenv("SNOMED_BRANCH", "MAIN")
    root_id = os.getenv("SNOMED_ROOT_ID", "404684003")  # Clinical finding
    release = os.getenv("SNOMED_RELEASE", "2026-09-01")
    max_concepts = limit or int(os.getenv("SNOMED_MAX_CONCEPTS", "0"))
    dataset = f"SNOMEDCT:{branch}:{release}"
    limiter = RateLimiter(int(os.getenv("SNOMED_RATE_LIMIT_RPM", "200")))
    headers = {"User-Agent": user_agent, "Accept": "application/json",
               "Accept-Language": os.getenv("ACCEPT_LANGUAGE", "en")}
    concepts_url = f"{base}/browser/{branch}/{release}/concepts"

    with driver.session(database=db_name()) as sess:
        sess.run("CREATE CONSTRAINT snomed_node_id IF NOT EXISTS FOR (n:SNOMED) REQUIRE n.id IS UNIQUE")
        run_uid = begin_run(sess, "SNOMED", dataset, release, force)
        if run_uid is None:
            emit("skipped", source="snomed", dataset=dataset, reason="Already ingested. Use --force to reload.")
            return
        ts = utc_iso()

        root = get_json(f"{concepts_url}/{root_id}", limiter=limiter, headers=headers)
        sess.run(UPSERT, id=root_id, title=_term(root), ds=dataset, ts=ts)
        attach_root(sess, run_uid, "SNOMED", "id", root_id)

        queue = deque([(root_id, None)])
        visited = set()
        while queue:
            if max_concepts and len(visited) >= max_concepts:
                emit("progress", source="snomed", message=f"Stopped at the limit of {max_concepts} concepts")
                break
            cid, parent = queue.popleft()
            if cid in visited:
                continue
            visited.add(cid)
            if len(visited) % 100 == 0:
                emit("progress", source="snomed", message=f"{len(visited)} concepts, {len(queue)} queued")
            try:
                if cid != root_id:
                    full = get_json(f"{concepts_url}/{cid}", limiter=limiter, headers=headers)
                    sess.run(UPSERT, id=cid, title=_term(full), ds=dataset, ts=ts)
                if parent:
                    sess.run("MATCH (p:SNOMED {id: $p}), (c:SNOMED {id: $c}) MERGE (p)-[:HAS_CHILD]->(c)",
                             p=parent, c=cid)
                children = get_json(f"{concepts_url}/{cid}/children", limiter=limiter, headers=headers)
                items = children if isinstance(children, list) else children.get("items", [])
                for child in items:
                    child_id = child.get("conceptId") or child.get("id")
                    if child_id and child_id not in visited:
                        queue.append((child_id, cid))
            except Exception as exc:
                log.warning("Failed SNOMED concept %s: %s", cid, exc)

        emit("done", source="snomed", **finish_run(sess, run_uid, "SNOMED", dataset))
