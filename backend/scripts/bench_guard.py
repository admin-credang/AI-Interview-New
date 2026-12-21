"""Benchmark Guard-style OpenAI calls per model. Prints timing only, never the API key."""
import json
import statistics
import time

from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()
client = OpenAI(max_retries=0)

MODELS = ["gpt-4.1-mini", "gpt-4o-mini", "gpt-5.4-nano", "gpt-5.4-mini"]
RUNS = 5

SYSTEM = (
    "You are an interview guard. Classify the candidate's reply to the interview question into "
    "exactly one category: ANSWER, CLARIFICATION, TECHNICAL_QUERY, UNRELATED, REPEAT_REQUEST, "
    "UNCLEAR. 'response' is a short reply to say to the candidate (empty for ANSWER)."
)
SCHEMA = {
    "type": "object",
    "properties": {
        "category": {
            "type": "string",
            "enum": ["ANSWER", "CLARIFICATION", "TECHNICAL_QUERY",
                     "UNRELATED", "REPEAT_REQUEST", "UNCLEAR"],
        },
        "response": {"type": "string"},
    },
    "required": ["category", "response"],
    "additionalProperties": False,
}
QUESTION = "Explain how REST APIs work."
CASES = {
    "answer": ("REST APIs expose resources through URLs and use HTTP methods like GET, POST, "
               "PUT and DELETE. They are stateless, so each request carries everything the "
               "server needs. Responses usually use JSON, and status codes tell the client "
               "whether the call worked. Good REST design uses clear resource names, "
               "versioning, pagination and proper authentication such as tokens."),
    "repeat": "Can you repeat the question?",
    "explain": "Can you explain what you mean by REST?",
}


def call(model, answer):
    kwargs = dict(
        model=model,
        input=[
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": f"Question: {QUESTION}\nCandidate reply: {answer}"},
        ],
        text={"format": {"type": "json_schema", "name": "guard",
                         "schema": SCHEMA, "strict": True}},
        max_output_tokens=400,
        timeout=30,
    )
    if model.startswith("gpt-5"):
        kwargs["reasoning"] = {"effort": "low"}
    start = time.perf_counter()
    result = client.responses.create(**kwargs)
    ms = (time.perf_counter() - start) * 1000
    return ms, json.loads(result.output_text)["category"]


print(f"{'model':<14} {'case':<8} {'median_ms':>9} {'min':>6} {'max':>6}  category  failures")
for model in MODELS:
    for case, answer in CASES.items():
        times, cats, fails = [], set(), 0
        for _ in range(RUNS):
            try:
                ms, cat = call(model, answer)
                times.append(ms)
                cats.add(cat)
            except Exception as exc:  # report, never crash the whole run
                fails += 1
                last_error = f"{type(exc).__name__}: {str(exc)[:120]}"
        if times:
            print(f"{model:<14} {case:<8} {statistics.median(times):>9.0f} "
                  f"{min(times):>6.0f} {max(times):>6.0f}  {','.join(sorted(cats)):<9} {fails}")
        else:
            print(f"{model:<14} {case:<8}   FAILED  {last_error}")