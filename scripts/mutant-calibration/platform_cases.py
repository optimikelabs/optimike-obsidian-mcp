"""Add platform guards to four upstream cases that require a writer lease or exclusive hold."""
import sys


def guard_publication_cases(source):
    if sys.platform != "darwin":
        return source
    for case in ("Q10", "Q10b", "V7w", "V7p"):
        start = source.index(f"    // {case}:")
        guard = "    if (replaceable) {" if case == "V7p" else "    {"
        offset = source.index("\n" + guard + "\n", start) + 1
        source = source[:offset] + source[offset:].replace(guard, '    if (process.platform !== "darwin") {', 1)
        print(f"B {case}: unavailable on macOS (Linux lease / Windows exclusive hold)", flush=True)
    return source
