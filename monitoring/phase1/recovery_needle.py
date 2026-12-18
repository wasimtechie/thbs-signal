"""Run the original, pinned Field Assist engine locally on a synthetic visit."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "p0"))
from needle_worker import MODEL_SHA, evaluate, native_library, verify


def main(project):
    weights = project / ".local/model-assets/needle3.cact"
    verify(weights, MODEL_SHA)
    transcript = "The job is completed. The service test passed."
    samples = [{"field": field, "transcript": transcript} for field in ("outcome", "test_result")]
    result = evaluate(weights, native_library(project), samples)
    print(json.dumps({"transcript": transcript, "calls": result["examples"]}))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
