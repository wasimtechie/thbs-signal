"""Persist Needle datasets and shadow comparisons for the local training worker."""

import json
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from checkout_telemetry import attribute, resource, span, span_id
from knowledge import MAX_DATASET_BYTES
from needle_spec import DEADLINE_MINUTES, FIELDS, SERVICE
from storage import TENANT

DATASET_FIELDS = "id,name,filename,train_count,test_count,created_at"
FAILURES = Literal["baseline inference", "training", "export", "candidate inference", "worker interrupted"]
Hash = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Duration = Annotated[float, Field(ge=0, le=1_800_000)]


class Measurement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prediction: str | None
    valid: bool
    confidence: Annotated[float, Field(ge=0, le=1)] | None
    duration_ms: Duration


class Evaluation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sha256: Hash
    examples: Annotated[list[Measurement], Field(min_length=1, max_length=200)]


class Comparison(BaseModel):
    model_config = ConfigDict(extra="forbid")
    checkpoint_sha256: Hash
    baseline: Evaluation
    candidate: Evaluation
    training_ms: Duration
    export_ms: Duration


class FinishInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    comparison: Comparison | None = None
    failure: FAILURES | None = None


def parse_examples(filename, content):
    if not filename.lower().endswith(".jsonl"):
        raise HTTPException(415, "Upload a UTF-8 Needle training JSONL file.")
    if len(content.encode("utf-8")) > MAX_DATASET_BYTES:
        raise HTTPException(413, "The dataset file exceeds 256 KB.")
    examples, seen = [], {}
    for number, line in enumerate(content.removeprefix("\ufeff").splitlines(), 1):
        if not line.strip():
            continue
        if len(examples) >= 200:
            raise HTTPException(422, "A Needle dataset can contain up to 200 examples.")
        try:
            row = json.loads(line)
            if not isinstance(row, dict) or set(row) != {"split", "field", "transcript", "expected"}:
                raise ValueError
            split, field, query, expected = (row[key] for key in ("split", "field", "transcript", "expected"))
            if split not in ("train", "test") or not isinstance(field, str) or field not in FIELDS:
                raise ValueError
            if not isinstance(query, str) or not 1 <= len(query.strip().encode("utf-8")) <= 384:
                raise ValueError
            if any(ord(char) < 32 for char in query) or (expected is not None and expected not in FIELDS[field][2]):
                raise ValueError
        except (ValueError, TypeError, RecursionError):
            raise HTTPException(422, f"Invalid Needle example on line {number}. Check the split, field, transcript and expected label.") from None
        key = " ".join(query.casefold().split())
        if key in seen and (seen[key][0] != split or field in seen[key][1]):
            raise HTTPException(422, f"Line {number} repeats a transcript for this field or across splits.")
        seen.setdefault(key, (split, set()))[1].add(field)
        examples.append({**row, "transcript": query.strip()})
    train_count = sum(row["split"] == "train" for row in examples)
    test_count = len(examples) - train_count
    if train_count < 2 or test_count < 1:
        raise HTTPException(422, "Include at least two train examples and one separate test example.")
    return examples, train_count, test_count


def upload(db, name, filename, content):
    examples, train_count, test_count = parse_examples(filename, content)
    return db.execute(
        f"""INSERT INTO needle_datasets (tenant_id,id,name,filename,examples,train_count,test_count)
            VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING {DATASET_FIELDS}""",
        (TENANT, uuid4(), name, filename, Jsonb(examples), train_count, test_count),
    ).fetchone()


def expire_runs(db):
    db.execute(
        """UPDATE needle_training_runs SET status='failed',failure='worker interrupted',completed_at=clock_timestamp()
           WHERE tenant_id=%s AND status='running' AND started_at<now() - %s * interval '1 minute'""",
        (TENANT, DEADLINE_MINUTES),
    )


def snapshot(db):
    expire_runs(db)
    datasets = db.execute(
        f"SELECT {DATASET_FIELDS} FROM needle_datasets WHERE tenant_id=%s ORDER BY created_at DESC,id DESC",
        (TENANT,),
    ).fetchall()
    runs = db.execute(
        """SELECT r.id,r.dataset_id,d.name,r.status,r.started_at,r.completed_at,r.failure,r.result,o.delivered_at
           FROM needle_training_runs r JOIN needle_datasets d ON (d.tenant_id,d.id)=(r.tenant_id,r.dataset_id)
           LEFT JOIN network_telemetry_outbox o ON (o.tenant_id,o.id)=(r.tenant_id,r.id)
           WHERE r.tenant_id=%s ORDER BY r.created_at DESC,r.id DESC LIMIT 12""", (TENANT,),
    ).fetchall()
    return {"datasets": datasets, "runs": runs}


def queue(db, dataset):
    expire_runs(db)
    if db.execute("SELECT 1 FROM needle_datasets WHERE tenant_id=%s AND id=%s", (TENANT, dataset)).fetchone() is None:
        raise HTTPException(404, "Needle dataset was not found.")
    job = db.execute(
        """INSERT INTO needle_training_runs (tenant_id,id,dataset_id) VALUES (%s,%s,%s)
           ON CONFLICT DO NOTHING RETURNING id,status""", (TENANT, uuid4(), dataset),
    ).fetchone()
    if not job:
        raise HTTPException(409, "Wait for the current Needle training run to finish.")
    return job


def claim(db):
    expire_runs(db)
    return db.execute(
        """WITH pending AS (
             SELECT id,dataset_id FROM needle_training_runs WHERE tenant_id=%s AND status='queued'
             LIMIT 1 FOR UPDATE SKIP LOCKED
           )
           UPDATE needle_training_runs r SET status='running',started_at=clock_timestamp()
           FROM pending p, needle_datasets d
           WHERE r.tenant_id=%s AND r.id=p.id AND d.tenant_id=r.tenant_id AND d.id=p.dataset_id
           RETURNING r.id,d.examples""", (TENANT, TENANT),
    ).fetchone()


def compare(rows, comparison):
    tests = [row for row in rows if row["split"] == "test"]
    models = {"baseline": comparison.baseline, "candidate": comparison.candidate}
    if any(len(model.examples) != len(tests) for model in models.values()):
        raise HTTPException(422, "The comparison must measure all held-out examples.")
    stats, cases = {}, [{"field": row["field"], "expected": row["expected"]} for row in tests]
    for name, model in models.items():
        hits = false_calls = gate_passes = 0
        calibrated = name == "baseline"
        for row, case, measured in zip(tests, cases, model.examples):
            if measured.prediction is not None and measured.prediction not in FIELDS[row["field"]][2]:
                raise HTTPException(422, "Unexpected Needle prediction.")
            hits += measured.valid and measured.prediction == row["expected"]
            false_calls += row["expected"] is None and measured.prediction is not None
            gate_passes += (calibrated and measured.valid and measured.prediction is not None and measured.confidence is not None
                            and measured.confidence >= 0.7)
            # The older Field Assist engine can emit fallback scores for archives without a confidence head.
            case[name] = {**measured.model_dump(), "confidence": measured.confidence if calibrated else None}
        stats[name] = {"sha256": model.sha256, "matches": hits, "false_calls": false_calls,
                       "confidence_gate_passes": gate_passes if calibrated else None,
                       "mean_ms": sum(row.duration_ms for row in model.examples) / len(tests)}
    return {**stats, "cases": cases, "test_count": len(tests), "checkpoint_sha256": comparison.checkpoint_sha256,
            "training_ms": comparison.training_ms, "export_ms": comparison.export_ms}


def telemetry(job, result, failed):
    trace = job["id"].hex
    started = int(job["started_at"].timestamp() * 1_000_000_000)
    attributes = {"needle.run.id": str(job["id"])}
    if result:
        attributes.update({"needle.training_ms": result["training_ms"], "needle.export_ms": result["export_ms"],
                           "needle.test.count": result["test_count"],
                           "needle.baseline.matches": result["baseline"]["matches"],
                           "needle.candidate.matches": result["candidate"]["matches"]})
    root = span(SERVICE, "Needle training comparison", trace, span_id(), None, started, 1, failed, **attributes)
    payloads = {"traces": {"resourceSpans": [root]}}
    if result:
        metrics = []
        for model in ("baseline", "candidate"):
            measured = result[model]
            fields = {"needle.test.matches": measured["matches"], "needle.test.count": result["test_count"],
                      "needle.test.false_calls": measured["false_calls"], "needle.test.mean_ms": measured["mean_ms"]}
            metrics.extend({"name": key, "gauge": {"dataPoints": [{
                "timeUnixNano": root["scopeSpans"][0]["spans"][0]["endTimeUnixNano"],
                "asDouble": float(value), "attributes": [attribute("needle.variant", model)],
            }]}} for key, value in fields.items())
        payloads["metrics"] = {"resourceMetrics": [{"resource": resource(SERVICE), "scopeMetrics": [{
            "scope": {"name": "signal.needle-training"}, "metrics": metrics,
        }]}]}
    return payloads


def finish(db, run_id, body):
    if (body.comparison is None) == (body.failure is None):
        raise HTTPException(422, "Report either a comparison or a failure.")
    job = db.execute(
        """SELECT r.id,r.status,r.started_at,d.examples FROM needle_training_runs r
           JOIN needle_datasets d ON (d.tenant_id,d.id)=(r.tenant_id,r.dataset_id)
           WHERE r.tenant_id=%s AND r.id=%s FOR UPDATE OF r""", (TENANT, run_id),
    ).fetchone()
    if job is None or job["status"] not in ("running", "succeeded", "failed"):
        raise HTTPException(409, "This run was not claimed by the trainer.")
    if job["status"] != "running":
        return {"status": job["status"]}
    result = compare(job["examples"], body.comparison) if body.comparison else None
    state = "succeeded" if result else "failed"
    db.execute(
        """UPDATE needle_training_runs SET status=%s,result=%s,failure=%s,completed_at=clock_timestamp()
           WHERE tenant_id=%s AND id=%s""",
        (state, Jsonb(result) if result else None, body.failure, TENANT, run_id),
    )
    db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
               (TENANT, run_id, Jsonb(telemetry(job, result, not result))))
    return {"status": state}
