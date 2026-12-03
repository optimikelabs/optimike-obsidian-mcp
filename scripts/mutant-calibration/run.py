"""Run from a clone containing all three pins. Only disposable checkouts are modified."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
from catalog import MUTANTS, PINS
from memory import wait_for_memory
from platform_cases import guard_publication_cases

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
PUBLISH = "scripts/test-headless-markdown-publish.mjs"
RECOVER = "scripts/test-headless-markdown-recovery.mjs"
SECTIONS = {
    "B": "inert activation functional refusals lastminute renewal races legacy crashes quarantine attribution workerkill".split(),
    "C": "inert surface revert external witness confirmation crashes resume-refusals retry foreign window identity displaced policy review2 parked".split(),
}
ENV = {key: value for key, value in os.environ.items()
       if not key.startswith(("OBSIDIAN_", "OPTIMIKE_", "MCP_", "SYNC_RECONCILER_"))
       and key not in ("NODE_OPTIONS", "NODE_PATH")}


# Assertion sites observed on these immutable sources. An unrelated red
# assertion (e.g. a CI timeout) must never be scored as a calibrated kill.
KILL_SITES = {
    "A1": {"test-sync-reconciler.mjs": {759}, "test-sync-reconciler-cases.mjs": {705}},
    "A3": {"test-sync-reconciler.mjs": {342}, "test-sync-reconciler-cases.mjs": {424}},
    "A4": {"test-sync-reconciler.mjs": {61}, "test-sync-reconciler-cases.mjs": {23}},
    "A5": {"test-sync-reconciler.mjs": {440}},
    "A6": {"test-sync-reconciler-cases.mjs": {299}},
    "B1": {Path(PUBLISH).name: {1083}},
    "B2": {Path(PUBLISH).name: {1269}},
    "B3": {Path(PUBLISH).name: {392}},
    "B4": {Path(PUBLISH).name: {1164}},
    "B5": {Path(PUBLISH).name: {646}},
    "B6": {Path(PUBLISH).name: {363}},
    "C2": {Path(RECOVER).name: {518}},
    "C3": {Path(RECOVER).name: {503}},
    "C4": {Path(RECOVER).name: {614}},
    "C6": {Path(RECOVER).name: {481}},
}


def commands(suite, first, output):
    if suite == "A":
        return [["node", "scripts/" + name + ".mjs"] for name in (
            "test-sync-reconciler", "test-sync-reconciler-cases", "test-sync-reconciler-sqlite-race"
        )] + [["node", "scripts/sync-reconciler-generator/run.mjs", "--seed", "285", "--count", "4096",
               "--output", str(output)]]
    cmd = ["node", PUBLISH, "--trials=1"] if suite == "B" else ["node", RECOVER]
    if not first:
        return [cmd]
    # The upstream --only switch runs each selected section with its ordinary budget.
    rest = [section for section in SECTIONS[suite] if section != first]
    return [cmd + ["--only=" + first], cmd + ["--only=" + ",".join(rest)]]


def run(cmd, cwd, log):
    wait_for_memory()
    print(log.name, " ".join(cmd), flush=True)
    with log.open("w", encoding="utf-8") as out:
        return subprocess.run(cmd, cwd=cwd, env=ENV, stdout=out, stderr=subprocess.STDOUT).returncode


def suite_check(suite, name, cwd, out, first=""):
    failures = []
    for n, command in enumerate(commands(suite, first, out / (name + "-seeds")), 1):
        log = out / f"{name}-{n}.log"
        status = run(command, cwd, log)
        if command[1].endswith("generator/run.mjs"):
            summary_file = Path(command[-1]) / "summary.json"
            if not summary_file.exists():
                raise RuntimeError(f"No completed generator summary: {log}")
            summary = json.loads(summary_file.read_text(encoding="utf-8"))
            if (summary["seed"], summary["count"]) != (285, 4096) or not all(
                summary["checks"].get(inv, 0) > 0 for inv in ("I1", "I2", "I3", "I4", "I5")
            ):
                raise RuntimeError(f"Incomplete generator budget or invariant coverage: {log}")
            semantic = summary["failedScenarios"] > 0
            if status != int(semantic):
                raise RuntimeError(f"Generator exit and summary disagree: {log}")
        else:
            content = log.read_text(encoding="utf-8", errors="replace")
            script = Path(command[1]).name
            sites = KILL_SITES.get(name, {}).get(script, set())
            semantic = (status == 1 and "AssertionError [ERR_ASSERTION]" in content and
                        any(f"/{script}:{line}:" in content for line in sites))
        if status:
            if not semantic or name.endswith("original"):
                raise RuntimeError(f"Unscored suite failure: {log}")
            failures.append(log.name)
            if suite != "A":
                break
    return ("killed", failures) if failures else ("survived", [])


def probe(cwd, out, mutant, *, mutated):
    # Apply assertions only after scoring the original suite; always put it back.
    patch = HERE / (mutant.id + ".patch")
    if not patch.exists():
        return
    command = ["node", RECOVER, "--only=confirmation"]
    label = "mutant" if mutated else "original"
    log = out / f"{mutant.id}-extra-{label}.log"
    subprocess.run(["git", "apply", str(patch)], cwd=cwd, check=True)
    try:
        status = run(command, cwd, log)
        content = log.read_text(encoding="utf-8", errors="replace")
        if mutated:
            if status != 1 or f"{mutant.id}:" not in content or "AssertionError" not in content:
                raise RuntimeError(f"Uncalibrated proposed assertion: {log}")
        elif status:
            raise RuntimeError(f"Proposed assertion fails on original: {log}")
    finally:
        subprocess.run(["git", "apply", "-R", str(patch)], cwd=cwd, check=True)


def calibrate(suite, members, cwd, out):
    subprocess.run(["git", "clone", "-q", "--local", "--no-checkout", str(REPO), str(cwd)], check=True)
    subprocess.run(["git", "checkout", "-q", "--detach", PINS[suite]], cwd=cwd, check=True)
    if suite == "B" and sys.platform == "darwin":
        file = cwd / PUBLISH
        file.write_text(guard_publication_cases(file.read_text(encoding="utf-8")), encoding="utf-8")
    def checked(cmd, label):
        log = out / (label + ".log")
        if run(cmd, cwd, log):
            raise RuntimeError(f"Setup/build failure: {log}")
    checked(["npm", "ci", "--no-audit", "--no-fund"], suite + "-install")
    checked(["npm", "run", "build"], suite + "-build")
    suite_check(suite, suite + "-original", cwd, out)
    if suite == "A":
        witness = cwd / "scripts" / "calibration-path-witness.mjs"
        shutil.copyfile(HERE / "path-witness.mjs", witness)
        checked(["node", str(witness)], "A-original-path-identity")
    if suite == "C":
        witness = HERE / "confirmation-witness.patch"
        subprocess.run(["git", "apply", str(witness)], cwd=cwd, check=True)
        try:
            checked(["node", PUBLISH, "--trials=1", "--only=attribution"], "C-original-confirmation")
        finally:
            subprocess.run(["git", "apply", "-R", str(witness)], cwd=cwd, check=True)
    for m in members:
        source = cwd / m.file
        original = source.read_text(encoding="utf-8")
        if original.count(m.original) != 1:
            raise RuntimeError(f"{m.id}: source anchor is not unique")
        line = original[:original.index(m.original)].count("\n") + 1
        probe(cwd, out, m, mutated=False)
        try:
            source.write_text(original.replace(m.original, m.replacement), encoding="utf-8")
            checked(["npm", "run", "build"], m.id + "-build")
            outcome, evidence = suite_check(suite, m.id, cwd, out, m.first)
            row = dict(id=m.id, file=m.file, line=line, outcome=outcome, evidence=evidence)
            if (HERE / (m.id + ".patch")).exists():
                probe(cwd, out, m, mutated=True)
                row["extra"] = "passed original, failed mutant"
            (out / (m.id + ".json")).write_text(json.dumps(row, indent=2) + "\n", encoding="utf-8")
            print(json.dumps(row), flush=True)
        finally:
            source.write_text(original, encoding="utf-8")
            subprocess.run(["git", "diff", "--exit-code", "HEAD", "--", "src"], cwd=cwd, check=True)
            # Rebuild the restored source before running the next original-side witness.
            checked(["npm", "run", "build"], m.id + "-restore")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ids", nargs="*", help="A, B, C or individual mutant IDs (default: all)")
    parser.add_argument("--output", type=Path, help="new directory for result JSON and logs")
    args = parser.parse_args()
    allowed = set(PINS) | {m.id for m in MUTANTS}
    if set(args.ids) - allowed:
        parser.error("unknown suite or mutant")
    if args.output:
        out = args.output.resolve()
        out.mkdir(parents=True, exist_ok=False)
    else:
        out = Path(tempfile.mkdtemp(prefix="mutation-results-")).resolve()
    print("Results:", out, flush=True)
    with tempfile.TemporaryDirectory(prefix="mutation-checkouts-") as root:
        for suite in PINS:
            selected = [m for m in MUTANTS if m.id[0] == suite and
                        (not args.ids or suite in args.ids or m.id in args.ids)]
            if selected:
                calibrate(suite, selected, Path(root) / suite, out)


if __name__ == "__main__":
    main()
