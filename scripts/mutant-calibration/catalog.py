"""One unique production-source substitution per mutant, on the suite's pinned tree."""
from dataclasses import dataclass

PINS = {
    "A": "65f0d6245014010e20e85c0f1f7b9357373fa2c7",
    "B": "3f3e83ea814f65a77573096979611fd9af48e86f",
    "C": "95d554963fd3e1791fdd45a90209a505ad5e53a0",
}


@dataclass(frozen=True)
class Mutant:
    id: str
    file: str
    original: str
    replacement: str
    description: str
    first: str = ""


R = "src/services/syncReconciler/reconciler.ts"
D = "src/services/syncReconciler/detect.ts"
L = "src/services/syncReconciler/ledger.ts"
P = "src/services/operations/headlessMarkdownPublication.ts"
J = "src/services/operations/headlessOperationJournal.ts"

MUTANTS = [
    Mutant("A1", R, "return judged;", "this.options.ledger.recordWrite({ ...judged, unconfirmed: false });\n      return { ...judged, unconfirmed: false };",
           "Confirm an in-flight intent from observed bytes"),
    Mutant("A2", R, '${f.kind}|${f.operationId ?? ""}|${line}|${n}', '${f.kind}|${line}|${n}',
           "Omit the operation ID from proven-loss notification keys"),
    Mutant("A3", R, "const fresh = proven.filter(signature => !already.has(signature));", "const fresh = proven;",
           "Notify previously reported proven losses again"),
    Mutant("A4", D, "inHeadAt ? anchoredCount(head.text!, inHeadAt) : undefined",
           "inHeadAt ? Math.max(0, anchoredCount(head.text!, inHeadAt) - 1) : undefined",
           "Undercount an intact anchored line by one"),
    Mutant("A5", D, "return [...losses.values()];", "return [];",
           "Discard merged identical insertions"),
    Mutant("A6", L, "Number(a.publication_rank) - Number(b.publication_rank)",
           "Number(a.inscription) - Number(b.inscription)", "Use import order instead of publication rank"),
    Mutant("B1", P, "try { native(from, to); return; }", "try { renameSync(from, to); return; }",
           "Clobber an occupied native rename destination", "quarantine"),
    Mutant("B2", P, 'if (filesystemIdentity(entry) !== identity) return "kept";', "// trust the earlier descriptor check",
           "Skip the last POSIX directory-entry identity check", "quarantine"),
    Mutant("B3", P, "await file.sync();", "// publish without syncing the staged bytes",
           "Skip the stage fsync before publication", "functional"),
    Mutant("B4", P, "const expected = ours(parked);", "const expected = (_observed: Observed) => true;",
           "Treat a parked quarantine file as disposable", "quarantine"),
    Mutant("B5", "src/services/vaultPathIdentity.ts", '.normalize("NFC")', "",
           "Ignore canonical Unicode equivalence when resolving vault names", "refusals"),
    Mutant("B6", P, "await file.chmod(image.mode);", "// retain the private stage mode",
           "Lose the original note mode on replacement", "functional"),
    Mutant("C1", J, "const current = this.publication(id);\n    if (!current || current.afterSha256",
           'const current = this.publication(id);\n    if (!current) return !!this.db.prepare("SELECT 1 FROM headless_markdown_publications WHERE after_sha256 = ?").get(observedSha256);\n    if (!current || current.afterSha256',
           "Confirm an unknown operation from another intent's matching digest", "confirmation"),
    Mutant("C2", J, '["unconfirmed", "published"].includes(current.state)',
           '["unconfirmed", "published", "not_published"].includes(current.state)',
           "Promote an intent proven not published", "confirmation"),
    Mutant("C3", J, "current.afterSha256 !== observedSha256 || ", "",
           "Accept the wrong digest for a known intent", "confirmation"),
    Mutant("C4", J, 'SET dispatched = 1, updated_at', 'SET dispatched = 0, updated_at',
           "Forget that an operation was already dispatched", "crashes"),
    Mutant("C5", J, "WHERE rank > ? ORDER BY rank", "WHERE rank >= ? ORDER BY rank",
           "Repeat the boundary intent when paging the recovery journal"),
    Mutant("C6", J, "sha256: String(row.sha256), identity: String(row.identity)",
           "sha256: String(row.identity), identity: String(row.identity)",
           "Return the file identity instead of the retained witness digest", "witness"),
]
