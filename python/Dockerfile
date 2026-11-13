# The ingest container: imports DrugBank, RxNorm, ICD-11 and SNOMED into Neo4j, then exits.
#   docker compose run --rm ingest --sources rxnorm --limit 20
# Arguments after the service name go straight to `python -m ingest` (see ingest/__main__.py).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY ingest ./ingest

# Run as an unprivileged user (same uid as the API image's "node" user). --dump /data/dumps writes to the dumps volume.
RUN useradd --create-home --uid 1000 ingest && mkdir -p /data/dumps && chown -R ingest /data
USER ingest

ENTRYPOINT ["python", "-m", "ingest"]
