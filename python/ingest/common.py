"""Shared helpers: progress events, rate limiting, HTTP retries and ingest-run bookkeeping."""

import json
import logging
import os
import time
import uuid
from datetime import datetime, timezone

import requests

log = logging.getLogger("ingest")

RETRY_STATUSES = (429, 500, 502, 503, 504)


def utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def db_name() -> str:
    return os.getenv("NEO4J_DB", "neo4j")


def emit(event: str, **fields) -> None:
    """Print one progress event as a JSON line. The Node server streams these to the caller."""
    print(json.dumps({"event": event, "at": utc_iso(), **fields}, default=str), flush=True)


class RateLimiter:
    def __init__(self, requests_per_minute: int):
        self.min_interval = 60.0 / max(1, requests_per_minute)
        self.last_ts = 0.0

    def wait(self) -> None:
        delta = time.monotonic() - self.last_ts
        if delta < self.min_interval:
            time.sleep(self.min_interval - delta)
        self.last_ts = time.monotonic()


def _sleep_before_retry(response, attempt: int) -> None:
    retry_after = response.headers.get("Retry-After") if response is not None else None
    if retry_after:
        try:
            time.sleep(float(retry_after))
            return
        except ValueError:
            pass
    time.sleep(min(2 ** attempt, 30))


def get_json(url, *, limiter, headers=None, params=None, max_retries=6, timeout=60, on_unauthorized=None):
    """GET with rate limiting and retries on throttling, server errors and dropped connections."""
    attempt = 0
    while True:
        attempt += 1
        limiter.wait()
        try:
            response = requests.get(url, headers=headers() if callable(headers) else (headers or {}),
                                    params=params or {}, timeout=timeout)
        except (requests.ConnectionError, requests.Timeout) as exc:
            if attempt < max_retries:
                log.warning("Connection problem on %s (attempt %d/%d): %s", url, attempt, max_retries, exc)
                time.sleep(min(2 ** attempt, 30))
                continue
            raise
        if response.status_code == 401 and on_unauthorized and attempt < max_retries:
            on_unauthorized()
            continue
        if response.status_code in RETRY_STATUSES and attempt < max_retries:
            log.warning("HTTP %s on %s (attempt %d/%d)", response.status_code, url, attempt, max_retries)
            _sleep_before_retry(response, attempt)
            continue
        response.raise_for_status()
        return response.json()


def begin_run(sess, label: str, dataset: str, release: str, force: bool):
    """Start an ingest run. Returns the run id, or None when this dataset was already fully ingested."""
    done = sess.run(
        "MATCH (i:Ingest {dataset: $ds}) WHERE i.finishedAt IS NOT NULL RETURN i.uid AS uid LIMIT 1",
        ds=dataset,
    ).single()
    if done and not force:
        return None

    if force:
        sess.run("MATCH (i:Ingest {dataset: $ds}) DETACH DELETE i", ds=dataset)
        sess.run(
            f"MATCH (n:{label} {{ds: $ds}}) CALL {{ WITH n DETACH DELETE n }} IN TRANSACTIONS OF 5000 ROWS",
            ds=dataset,
        )
    else:
        # Clear the marker of an earlier run that crashed before finishing.
        sess.run("MATCH (i:Ingest {dataset: $ds}) WHERE i.finishedAt IS NULL DETACH DELETE i", ds=dataset)

    run_uid = str(uuid.uuid4())
    sess.run(
        "CREATE (:Ingest {uid: $uid, dataset: $ds, release: $release, startedAt: $ts})",
        uid=run_uid, ds=dataset, release=release, ts=utc_iso(),
    )
    return run_uid


def attach_root(sess, run_uid: str, label: str, key: str, value: str) -> None:
    sess.run(
        f"MATCH (i:Ingest {{uid: $uid}}), (r:{label} {{{key}: $value}}) MERGE (i)-[:ROOT]->(r)",
        uid=run_uid, value=value,
    )


def finish_run(sess, run_uid: str, label: str, dataset: str) -> dict:
    """Mark the run finished. Only finished datasets are read by the server's concept linker."""
    nodes = sess.run(f"MATCH (n:{label} {{ds: $ds}}) RETURN count(n) AS c", ds=dataset).single()["c"]
    edges = sess.run(
        f"MATCH (:{label} {{ds: $ds}})-[r:HAS_CHILD]->(:{label} {{ds: $ds}}) RETURN count(r) AS c", ds=dataset
    ).single()["c"]
    sess.run(
        "MATCH (i:Ingest {uid: $uid}) SET i.finishedAt = $ts, i.nodeCount = $n, i.edgeCount = $e",
        uid=run_uid, ts=utc_iso(), n=nodes, e=edges,
    )
    return {"dataset": dataset, "nodes": nodes, "edges": edges}
