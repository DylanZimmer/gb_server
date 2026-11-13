"""Joins the imported sources into one graph (was unify_graph() in Codex).

Codex compared every RxNorm node with every DrugBank node (and SNOMED with ICD), which does
not finish on full data. These joins use indexes instead. Matching on codes was dropped because
RxCUIs never equal DrugBank IDs and SNOMED IDs never equal ICD codes.
Concept IDs are assigned afterwards by the Node server's linker (POST /v1/admin/link).
"""

import logging

from .common import db_name, emit, utc_iso

log = logging.getLogger("ingest.unify")


def run(driver):
    emit("progress", source="unify", message="Joining sources into one graph")
    with driver.session(database=db_name()) as sess:
        for stmt in (
            "CREATE INDEX global_concept_code IF NOT EXISTS FOR (n:Concept) ON (n.code)",
            "CREATE INDEX rxn_name IF NOT EXISTS FOR (n:RXN) ON (n.name)",
            "CREATE INDEX drug_title IF NOT EXISTS FOR (n:DRUG) ON (n.title)",
            "CREATE INDEX icd_title IF NOT EXISTS FOR (n:ICD) ON (n.title)",
            "CREATE INDEX snomed_title IF NOT EXISTS FOR (n:SNOMED) ON (n.title)",
        ):
            sess.run(stmt)
        sess.run("CALL db.awaitIndexes(300)")

        sess.run("MERGE (g:G_ROOT {id: 'GLOBAL_ROOT'}) ON CREATE SET g.title = 'Global Root', g.initializedAt = $ts",
                 ts=utc_iso())
        sess.run("MATCH (:Ingest)-[:ROOT]->(root) SET root:Source")
        for label in ("DRUG", "SNOMED", "RXN", "ICD"):
            sess.run(f"MATCH (n:{label}) WHERE NOT n:Source AND NOT n:Concept "
                     "CALL { WITH n SET n:Concept } IN TRANSACTIONS OF 10000 ROWS")

        rx_links = sess.run("""
            MATCH (d:DRUG:Concept) WHERE d.title IS NOT NULL
            MATCH (r:RXN:Concept {name: toLower(d.title)})
            MERGE (r)-[rel:SAME_AS]->(d) ON CREATE SET rel.derivedBy = 'name_match'
            RETURN count(rel) AS c
        """).single()["c"]
        snomed_links = sess.run("""
            MATCH (i:ICD:Concept) WHERE i.title IS NOT NULL
            MATCH (s:SNOMED:Concept {title: i.title})
            MERGE (s)-[rel:MAPS_TO]->(i) ON CREATE SET rel.derivedBy = 'title_match'
            RETURN count(rel) AS c
        """).single()["c"]
        sess.run("MATCH (g:G_ROOT {id: 'GLOBAL_ROOT'}) WITH g MATCH (src:Source) MERGE (g)-[:HAS_SOURCE]->(src)")
    emit("done", source="unify", rxnorm_drugbank_links=rx_links, snomed_icd_links=snomed_links)
