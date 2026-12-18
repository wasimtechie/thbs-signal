"""Claim Signal jobs on the Mac and evaluate both archives with Field Assist's native engine."""

import argparse
import ctypes as c
import hashlib
import hmac
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import UUID

from needle_spec import FIELDS, instruction_for, tool_for, training_example

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / ".pulse-needle"
MODEL_SHA = "c9d915eca282ed42d1a09b143b592adb4cc6744ffe2d294adf5cfc5548170c38"
RUNTIME_SHA = "c1b955778dcb79c92efaf5606f94e9d3a4ed85e093096b41e502bc9748a90614"
BASE_SHA = "c234c70dccc7a9115e7c41ac2e41d3655fea3b85c245dd898b46179fb90c6c0c"
TOKENIZER_SHA = "97dfd5666620b19875deba9e55953d312364e7763bd08bee428b94f1b9491b25"
RENDERER_SHA = "fdd7b4580bb740ea15fd5407ccfd12e334bbe40d7ed19aef162afb71fadebcd5"
BASE = STATE / "checkpoints" / "needle3.safetensors"
TOKENIZER = STATE / "tokenizer.model"
RENDERER = STATE / "render" / "libcactus.dylib"
ENDPOINT = "http://127.0.0.1:4180/api/v1/internal/needle"


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def verify(path, expected):
    if digest(path) != expected:
        raise ValueError(f"Unexpected SHA-256 for {path.name}")


def subprocess_env():
    return {
        **{key: os.environ[key] for key in ("PATH", "TMPDIR", "LANG", "LC_ALL") if key in os.environ},
        "XDG_CACHE_HOME": str(STATE / "cache"), "HF_HOME": str(STATE / "hf"), "HF_HUB_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1", "CACTUS_TELEMETRY": "0", "NEEDLE_TELEMETRY": "0",
        "CACTUS_LIB_PATH": str(RENDERER),
        "DO_NOT_TRACK": "1", "JAX_PLATFORMS": "cpu", "PYTHONUNBUFFERED": "1", "PYTHONDONTWRITEBYTECODE": "1",
    }


def native_library(project):
    archive = project / "packages/field_voice/native/macos-arm64/libneedle.a"
    verify(archive, RUNTIME_SHA)
    library = STATE / f"libneedle-{RUNTIME_SHA[:12]}.dylib"
    if not library.is_file():
        with tempfile.TemporaryDirectory(dir=STATE) as temporary:
            output = Path(temporary) / "libneedle.dylib"
            subprocess.run(["/usr/bin/clang++", "-dynamiclib", "-Xlinker", "-force_load",
                            "-Xlinker", str(archive), "-o", str(output)], check=True, timeout=30)
            output.replace(library)
    return library


def evaluate(weights, library, examples):
    engine = c.CDLL(str(library))
    engine.needle_load.argtypes = [c.c_char_p, c.c_ulonglong]
    engine.needle_init.argtypes = [c.c_char_p, c.c_char_p, c.c_char_p]
    engine.needle_complete.argtypes = [c.c_char_p, c.c_void_p, c.c_int, c.c_int, c.c_void_p, c.c_int]
    engine.needle_reset.restype = None
    binary = weights.read_bytes()
    if engine.needle_load(binary, len(binary)) < 0:
        raise ValueError("Needle archive could not be loaded.")
    results = []
    buffer = c.create_string_buffer(16_384)
    for row in examples:
        engine.needle_reset()
        field = row["field"]
        tool = tool_for(field)
        started = time.monotonic()
        if engine.needle_init(instruction_for(field).encode(), json.dumps([tool]).encode(), None) < 0:
            raise ValueError("Needle tool configuration failed.")
        size = engine.needle_complete(row["transcript"].encode(), None, 0, 1024, buffer, len(buffer))
        if size < 0 or size >= len(buffer):
            raise ValueError("Needle inference failed.")
        raw = json.loads(buffer.value)
        duration = (time.monotonic() - started) * 1000
        calls = raw.get("function_calls")
        label = None
        valid = isinstance(calls, list) and not calls
        if isinstance(calls, list) and len(calls) == 1 and isinstance(calls[0], dict):
            arguments = calls[0].get("arguments")
            if isinstance(arguments, dict) and set(arguments) == {"result"} and arguments["result"] in FIELDS[field][2]:
                label = arguments["result"]
                valid = calls[0].get("name") == tool["name"]
        validation = raw.get("validation")
        valid = valid and not (isinstance(validation, dict) and (validation.get("ungrounded") or validation.get("negated")))
        confidence = raw.get("confidence")
        results.append({"prediction": label, "valid": valid, "duration_ms": duration,
                        "confidence": confidence if type(confidence) in (int, float) and 0 <= confidence <= 1 else None})
    return {"sha256": digest(weights), "examples": results}


def trainer_request(operation, token, body):
    # The worker only sends claims and measured results to the loopback API.
    request = Request(f"{ENDPOINT}/{operation}", data=json.dumps(body).encode(), headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {token}",
    })
    with build_opener(ProxyHandler({})).open(request, timeout=10) as response:
        return json.loads(response.read(1_000_000))


def run_job(job, original, library):
    toolchain = Path(__file__).with_name("needle_toolchain.py")
    artifact = STATE / "runs" / str(UUID(job["id"]))
    artifact.mkdir(parents=True, exist_ok=True)
    adapter, candidate = artifact / "adapter.safetensors", artifact / "candidate.cact"
    tests = [example for example in job["examples"] if example["split"] == "test"]
    train = [training_example(example) for example in job["examples"] if example["split"] == "train"]
    evaluator = [sys.executable, "-B", __file__, "--evaluate"]
    runner = [sys.executable, "-B", str(toolchain)]
    env = subprocess_env()
    phase = "baseline inference"
    try:
        with tempfile.TemporaryDirectory(dir=artifact) as temporary:
            test_file, train_file = (Path(temporary) / name for name in ("test.json", "train.jsonl"))
            test_file.write_text(json.dumps(tests), encoding="utf-8")
            train_file.write_text("\n".join(map(json.dumps, train)) + "\n", encoding="utf-8")
            baseline = json.loads(subprocess.check_output(
                [*evaluator, original, library, test_file], env=env, timeout=120,
            ))
            with (artifact / "training.log").open("wb") as log:
                phase = "training"
                started = time.monotonic()
                subprocess.run([*runner, "train", BASE, TOKENIZER, train_file, adapter],
                               env=env, check=True, timeout=1080, stdout=log, stderr=subprocess.STDOUT)
                training_ms = (time.monotonic() - started) * 1000
                phase = "export"
                started = time.monotonic()
                subprocess.run([*runner, "export", BASE, original, adapter, candidate],
                               env=env, check=True, timeout=360, stdout=log, stderr=subprocess.STDOUT)
                export_ms = (time.monotonic() - started) * 1000
            phase = "candidate inference"
            scored = json.loads(subprocess.check_output(
                [*evaluator, candidate, library, test_file], env=env, timeout=120,
            ))
        return {"comparison": {"baseline": baseline, "candidate": scored, "checkpoint_sha256": BASE_SHA,
                               "training_ms": training_ms, "export_ms": export_ms}}
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Needle run {job['id']} stopped during {phase}: {type(error).__name__}", flush=True)
        return {"failure": phase}


def run_worker(project, key):
    original = project / ".local/model-assets/needle3.cact"
    for path, checksum in ((original, MODEL_SHA), (BASE, BASE_SHA), (TOKENIZER, TOKENIZER_SHA), (RENDERER, RENDERER_SHA)):
        verify(path, checksum)
    library = native_library(project)
    token = hmac.new(key.encode(), b"needle-worker-v1", hashlib.sha256).hexdigest()
    print("Field Assist Needle worker ready on the local Signal stack.", flush=True)
    completed = None
    while True:
        try:
            if completed:
                run_id, report = completed
                result = trainer_request(f"{run_id}/finish", token, report)
                print(f"Needle run {run_id} {result['status']}.", flush=True)
                completed = None
            job = trainer_request("claim", token, {})
            if job:
                print(f"Needle run {job['id']} started.", flush=True)
                completed = (job["id"], run_job(job, original, library))
                continue
        except HTTPError as error:
            if error.code < 500:
                raise RuntimeError(f"Signal rejected the trainer request (HTTP {error.code}).") from None
        except OSError:
            pass
        time.sleep(2)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--field-assist", type=Path, default=ROOT.parent / "field-assist")
    parser.add_argument("--evaluate", type=Path, nargs=3, metavar=("MODEL", "ENGINE", "EXAMPLES"))
    args = parser.parse_args()
    if args.evaluate:
        weights, library, examples = args.evaluate
        print(json.dumps(evaluate(weights, library, json.loads(examples.read_text(encoding="utf-8")))))
    else:
        key = os.environ.get("PULSE_SESSION_KEY")
        if not key:
            key = next((line.split("=", 1)[1].strip() for line in (ROOT / ".env.network-pulse").read_text().splitlines()
                        if line.startswith("PULSE_SESSION_KEY=")), "")
        if not key:
            parser.error("Run the Signal P0 initializer to create the local session key.")
        run_worker(args.field_assist.resolve(), key)
