"""RxNorm (US clinical drug naming) from the public RxNav API. No key needed."""

import logging
import os

from .common import RateLimiter, attach_root, begin_run, db_name, emit, finish_run, get_json, utc_iso

log = logging.getLogger("ingest.rxnorm")

UPSERT = """
UNWIND $rows AS r
MERGE (n:RXN {rxcui: r.rxcui})
ON CREATE SET n.createdAt = $ts
SET n.name = r.name, n.tty = r.tty, n.ds = $ds, n.updatedAt = $ts
WITH n
MATCH (p:RXN {rxcui: $parent})
MERGE (p)-[:HAS_CHILD]->(n)
"""


def _env_list(name, default):
    return [t.strip() for t in os.getenv(name, default).split(",") if t.strip()]


def run(driver, force=False, limit=0):
    prescribable = os.getenv("RXN_PRESCRIBABLE", "1") == "1"
    release = os.getenv("RXN_RELEASE_ID", "current")
    dataset = f"RxNorm:{'prescribable' if prescribable else 'all'}:{release}"
    force = force or os.getenv("RXFORCE", "0") == "1"
    limiter = RateLimiter(int(os.getenv("RATE_LIMIT_RPM", "120")))
    root_ttys = _env_list("RXN_ROOT_TTYS", "IN,MIN,PIN")
    child_ttys = set(_env_list("RXN_CHILD_TTYS", "SCD,SBD,GPCK,BPCK,SCDF,SBDF,SCDC,SBDC,BN"))
    base = "https://rxnav.nlm.nih.gov/REST" + ("/Prescribe" if prescribable else "")

    def rx_get(path, params=None):
        return get_json(f"{base}{path}", limiter=limiter, params=params)

    with driver.session(database=db_name()) as sess:
        sess.run("CREATE CONSTRAINT rxn_node_rxcui IF NOT EXISTS FOR (n:RXN) REQUIRE n.rxcui IS UNIQUE")
        run_uid = begin_run(sess, "RXN", dataset, release, force)
        if run_uid is None:
            emit("skipped", source="rxnorm", dataset=dataset, reason="Already ingested. Use --force to reload.")
            return
        ts = utc_iso()
        sess.run(
            "MERGE (n:RXN {rxcui: 'ROOT'}) ON CREATE SET n.name = 'RxNorm', n.tty = 'ROOT' SET n.ds = $ds",
            ds=dataset,
        )
        attach_root(sess, run_uid, "RXN", "rxcui", "ROOT")

        js = rx_get("/allconcepts.json", {"tty": " ".join(root_ttys)})
        roots = [
            {"rxcui": m["rxcui"], "name": m.get("name"), "tty": m.get("tty")}
            for m in js.get("minConceptGroup", {}).get("minConcept", [])
            if m.get("rxcui")
        ]
        only = set(_env_list("RXN_ONLY_RXCUIS", ""))  # a small demo subset, e.g. "5640,161" (ibuprofen, acetaminophen)
        if only:
            roots = [r for r in roots if r["rxcui"] in only]
        if limit:
            roots = roots[:limit]
        sess.run(UPSERT, rows=roots, parent="ROOT", ds=dataset, ts=ts)
        emit("progress", source="rxnorm", message=f"{len(roots)} ingredient concepts found")

        for idx, root in enumerate(roots):
            if idx % 100 == 0:
                emit("progress", source="rxnorm", message=f"Related concepts {idx}/{len(roots)}")
            try:
                rel = rx_get(f"/rxcui/{root['rxcui']}/allrelated.json")
            except Exception as exc:  # one failing concept should not stop the run
                log.warning("Skipped related concepts for %s: %s", root["rxcui"], exc)
                continue
            children = []
            for group in rel.get("allRelatedGroup", {}).get("conceptGroup", []):
                if group.get("tty") not in child_ttys:
                    continue
                props = group.get("conceptProperties", [])
                if isinstance(props, dict):
                    props = [props]
                children.extend(
                    {"rxcui": p["rxcui"], "name": p.get("name"), "tty": p.get("tty")}
                    for p in props if p.get("rxcui")
                )
            if children:
                sess.run(UPSERT, rows=children, parent=root["rxcui"], ds=dataset, ts=ts)

        emit("done", source="rxnorm", **finish_run(sess, run_uid, "RXN", dataset))
