"""Trusted, non-polling evaluator entry point. No remote token or network endpoint."""
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evaluator.judge import evaluate
from evaluator.sandbox import timings, startup_budget
from evaluator.verify import pin_local_engine


def standard_claim(task, image):
    p = task["problem"]
    return (
        task.get("leaseSeconds") == 45
        and task.get("stage") in ("dev", "official")
        and p.get("type") == "standard"
        and p.get("profile") == "standard"
        and p.get("steps", 1) == 1
        and p.get("policy") != "benchmark"
        and re.fullmatch(r"sha256:[a-f0-9]{64}", image) is not None
        and re.fullmatch(r"[a-f0-9]{64}", task["sourceHash"]) is not None
    )


def python_checked(task, image, environment):
    """A syntax-only hint for one exact claim; never a cached executable."""
    hint = task.get("pythonChecked")
    return (
        isinstance(hint, dict)
        and task["source"].get("language") == "python"
        and standard_claim(task, image)
        and hint == dict(job=task["job"], sourceHash=task["sourceHash"], environment=environment)
    )


def emit(**event):
    print(json.dumps(event, allow_nan=False, separators=(",", ":")), flush=True)


def main():
    request = json.load(sys.stdin)
    task = request["task"]
    image = task["image"]
    pin_local_engine()
    if standard_claim(task, image):
        startup_budget.set(25)
        settings = request.get('pool')
        if settings and 1 <= settings['limit'] <= 16:
            from evaluator.sandbox import SandboxPool, pool
            ledger = settings['ledger']
            if ledger is None:
                private = Path.home() / '.orch-pool'
                private.mkdir(mode=0o700, exist_ok=True)
                if private.is_symlink() or private.stat().st_mode & 0o077:
                    raise ValueError('unsafe pool directory')
                ledger = private / (settings['id']+'.sqlite')
            pool.set(SandboxPool(ledger, settings['limit']))
    trace = []
    timings.set(trace)
    cache = {"exe": request["cache"]} if request["cache"] else {}
    checked = python_checked(task, image, task["environment"])
    inline = standard_claim(task, image) and task["source"]["language"] == "python"
    report = evaluate(task["problem"], task["test"], task["source"], image, cache, "exe",
                      task.get("resume"), lambda progress: emit(progress=progress), checked,
                      inline_python=inline)
    emit(report=report, cache=None if request["cache"] else cache.get("exe"), hit=bool(request["cache"]),
         checked=checked, samples=trace[-3:])


if __name__ == "__main__":
    main()
