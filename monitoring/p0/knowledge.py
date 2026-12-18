"""Versioned knowledge uploads and bounded retrieval for the local reviewer."""

import csv
import io
import json
from uuid import uuid4

from fastapi import HTTPException

from storage import TENANT

MAX_DATASET_BYTES = 256 * 1024
MAX_ROWS = 500
COLUMNS = {"title", "content"}
DATASET_FIELDS = "id,name,filename,row_count,enabled,created_at"


def input_rows(filename, content):
    if filename.lower().endswith(".jsonl"):
        yield from (json.loads(line) for line in content.splitlines() if line.strip())
    elif filename.lower().endswith(".csv"):
        rows = csv.DictReader(io.StringIO(content, newline=""), strict=True)
        if not rows.fieldnames or len(rows.fieldnames) != 2 or set(rows.fieldnames) != COLUMNS:
            raise ValueError
        yield from rows
    else:
        raise HTTPException(415, "Upload a UTF-8 CSV or JSONL file.")


def parse_dataset(filename, content):
    try:
        if len(content.encode("utf-8")) > MAX_DATASET_BYTES:
            raise HTTPException(413, "The dataset file exceeds 256 KB.")
        entries = []
        for row in input_rows(filename, content.removeprefix("\ufeff")):
            if len(entries) == MAX_ROWS:
                raise HTTPException(422, "A dataset can contain up to 500 entries.")
            if not isinstance(row, dict) or set(row) != COLUMNS or not all(isinstance(row[key], str) for key in COLUMNS):
                raise ValueError
            title, body = row["title"].strip(), row["content"].strip()
            if not 1 <= len(title) <= 120 or not 1 <= len(body) <= 4000 or "\x00" in title + body:
                raise ValueError
            # JSONL fields can contain escaped Unicode even when the outer upload is valid UTF-8.
            (title + body).encode("utf-8")
            entries.append((title, body))
    except (ValueError, csv.Error):
        raise HTTPException(
            422, "Each entry must have a title (1–120 characters) and content (1–4,000 characters).",
        ) from None
    if not entries:
        raise HTTPException(422, "The dataset has no entries.")
    return entries


def list_datasets(db):
    return db.execute(
        f"SELECT {DATASET_FIELDS} FROM knowledge_datasets WHERE tenant_id=%s ORDER BY created_at DESC,id DESC",
        (TENANT,),
    ).fetchall()


def store_dataset(db, name, filename, entries):
    dataset = db.execute(
        f"""INSERT INTO knowledge_datasets (tenant_id,id,name,filename,row_count) VALUES (%s,%s,%s,%s,%s)
            RETURNING {DATASET_FIELDS}""", (TENANT, uuid4(), name, filename, len(entries)),
    ).fetchone()
    with db.cursor() as cursor:
        cursor.executemany(
            "INSERT INTO knowledge_entries (tenant_id,dataset_id,position,title,content) VALUES (%s,%s,%s,%s,%s)",
            [(TENANT, dataset["id"], index, title, body) for index, (title, body) in enumerate(entries, 1)],
        )
    return dataset


def set_dataset_enabled(db, dataset, enabled):
    result = db.execute(
        f"UPDATE knowledge_datasets SET enabled=%s WHERE tenant_id=%s AND id=%s RETURNING {DATASET_FIELDS}",
        (enabled, TENANT, dataset),
    ).fetchone()
    if result is None:
        raise HTTPException(404, "Dataset was not found.")
    return result


def find_reference(db, http_status, latency_over_target, verified):
    terms = ["checkout", str(http_status)]
    if latency_over_target:
        terms.append("latency")
    if verified:
        terms.extend(("SNMP", "dependency"))
    return db.execute(
        """SELECT d.name AS dataset,e.title,e.content
           FROM knowledge_entries e
           JOIN knowledge_datasets d ON (d.tenant_id,d.id)=(e.tenant_id,e.dataset_id)
           CROSS JOIN to_tsquery('simple', %s) query
           WHERE e.tenant_id=%s AND d.enabled AND e.terms @@ query
           ORDER BY ts_rank(e.terms,query) DESC,d.created_at DESC,d.id,e.position
           LIMIT 1""", (" | ".join(terms), TENANT),
    ).fetchone()
