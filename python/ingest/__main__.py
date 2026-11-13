"""Command line entry point.

    python -m ingest --sources rxnorm,drugbank [--force] [--limit 50] [--no-unify] [--dump DIR]

Run from the gb_server/python folder. Reads gb_server/.env when python-dotenv is installed.
Exit code 0 when every requested source succeeded or was skipped, 1 when any failed.
"""

import argparse
import logging
import os
import sys
from pathlib import Path

try:
    from dotenv import load_dotenv

    load_dotenv(Path(__file__).resolve().parents[2] / ".env")
except ImportError:
    pass

from neo4j import GraphDatabase  # noqa: E402

from . import drugbank, dump, icd11, rxnorm, snomed, unify  # noqa: E402
from .common import emit  # noqa: E402

SOURCES = {"rxnorm": rxnorm.run, "drugbank": drugbank.run, "icd11": icd11.run, "snomed": snomed.run}
log = logging.getLogger("ingest")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m ingest", description="Import drug and condition sources into Neo4j")
    parser.add_argument("--sources", default=os.getenv("INGEST_SOURCES", "rxnorm,drugbank,icd11,snomed"),
                        help="comma-separated: " + ",".join(SOURCES))
    parser.add_argument("--force", action="store_true", default=os.getenv("FORCE", "0") == "1",
                        help="delete and reload datasets that were already imported")
    parser.add_argument("--limit", type=int, default=0, help="max records per source (for testing)")
    parser.add_argument("--no-unify", action="store_true", help="skip joining sources afterwards")
    parser.add_argument("--dump", metavar="DIR", help="write every imported record to DIR as JSON lines")
    args = parser.parse_args(argv)

    logging.basicConfig(stream=sys.stderr, level=getattr(logging, os.getenv("LOG_LEVEL", "INFO").upper(), logging.INFO),
                        format="%(asctime)s | %(levelname)s | %(name)s | %(message)s")

    sources = [s.strip().lower() for s in args.sources.split(",") if s.strip()]
    unknown = [s for s in sources if s not in SOURCES]
    if unknown:
        emit("error", message=f"Unknown sources: {', '.join(unknown)}")
        return 2
    uri = os.getenv("NEO4J_URI")
    if not uri:
        emit("error", message="NEO4J_URI is not set")
        return 2

    driver = GraphDatabase.driver(uri, auth=(os.getenv("NEO4J_USER", "neo4j"), os.getenv("NEO4J_PASSWORD", "")))
    ok = True
    try:
        driver.verify_connectivity()
        emit("start", sources=sources, force=args.force, limit=args.limit)
        for name in sources:
            emit("progress", source=name, message=f"Ingesting {name}")
            try:
                SOURCES[name](driver, force=args.force, limit=args.limit)
            except Exception as exc:
                ok = False
                log.exception("%s failed", name)
                emit("error", source=name, message=str(exc))
        if not args.no_unify:
            unify.run(driver)
        if args.dump:
            dump.run(driver, args.dump)
    except Exception as exc:
        ok = False
        log.exception("Ingest stopped")
        emit("error", message=str(exc))
    finally:
        driver.close()
    emit("finished", ok=ok)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
