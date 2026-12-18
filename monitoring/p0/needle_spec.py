"""The two one-field tools exposed by Field Assist's NeedleVisitExtractor."""

FIELDS = {
    "outcome": ("record_claimed_outcome", "visit outcome", ("completed", "partial", "blocked", "hold", "referred")),
    "test_result": ("record_operational_test", "service test result", ("passed", "failed", "not_tested")),
}
SERVICE = "field-assist-needle"
DEADLINE_MINUTES = 30


def tool_for(field):
    name, label, values = FIELDS[field]
    return {
        "name": name,
        "description": f"Record the {label}.",
        "parameters": {
            "type": "object",
            "properties": {"result": {"type": "string", "enum": list(values)}},
            "required": ["result"],
        },
    }


def instruction_for(field):
    label = FIELDS[field][1]
    return f"Extract only the explicitly stated {label}. Preserve negation. Do not infer missing facts."


def training_example(example):
    field = example["field"]
    tool = tool_for(field)
    answers = [] if example["expected"] is None else [{"name": tool["name"], "arguments": {"result": example["expected"]}}]
    return {"query": example["transcript"], "tools": [tool], "answers": answers, "system": instruction_for(field)}
