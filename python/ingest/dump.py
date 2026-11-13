"""Full field printout of every imported source (backlog 1.01), replacing print_databases().

Writes one JSON object per line per source, streaming from Neo4j so memory stays flat.
"""

import json
import os

from .common import db_name, emit

LABELS = {"DRUG": "drugbank", "RXN": "rxnorm", "SNOMED": "snomed", "ICD": "icd11"}


def run(driver, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for label, name in LABELS.items():
        path = os.path.join(out_dir, f"{name}.jsonl")
        count = 0
        with driver.session(database=db_name()) as sess, open(path, "w", encoding="utf-8") as fh:
            for record in sess.run(f"MATCH (n:{label}) RETURN properties(n) AS p"):
                fh.write(json.dumps(record["p"], ensure_ascii=False, default=str) + "\n")
                count += 1
        emit("dumped", source=name, path=path, records=count)
