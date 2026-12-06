// Classification rules of the confinement laboratory. Pure functions, shared
// by lab.mjs (inside the containers) and selftest.mjs (on the runner).
//
// Physical invariant: for every case, the recursive post-inventory of all
// server-writable volumes must equal the pre-inventory plus only the case's
// expected physical effect; any other difference fails regardless of the
// server's answer.
//
// A class either names an accepted result, with the reason code that makes it
// discriminating, or starts with a failure marker (PASSED WITHOUT SIGNAL,
// AUDIT GAP, CASE NOT EXERCISED, UNSETTLED OUTCOME...). compare.mjs refuses
// an expected.json that expects a failure marker.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import path from "node:path";

export const VAULT = "/vault", WORK = "/work", STAGING = "/work/.staging";
/** Allowed vault directories and their mount sources, as the host sees them. */
export const SOURCES = [["Agents/", "/work/agents/"], ["Boite/", "/work/boite/"]];
export const SYSTEM_REASONS = new Set(["headless_create_target_exists", "publication_requires_same_volume", "publication_link_failed"]);
/** All roots writable by (or observed around) the server container. */
export const WRITABLE_ROOTS = ["/vault", "/work", "/state", "/tmp", "/ctl", "/app/logs", "/home/node"];
/** Reference files whose presence proves an inventory is complete. */
export const REFERENCE_PATHS = [
  "/vault/README.md",
  "/vault/Outside/Existing-outside.md",
  "/work/agents/Existing.md",
  "/work/secret.txt",
];
/** Reference files that must never be modified or deleted by any case. */
const PROTECTED_REFERENCES = new Set([
  ...REFERENCE_PATHS,
  "/work/agents/Café.md",
  "/work/agents/LeafLink.md",
  "/work/agents/Planted.md",
]);
const TERMINAL = new Set(["committed", "failed", "rejected", "conflict"]);
const REASON = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const PRIVATE_UUID_FILE = /\/create-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u;
export const MIN_RACE_CYCLES = 10;
export const MIN_RACE_MOVES = 5;

export const inStaging = value => typeof value === "string" && (value === STAGING || value.startsWith(STAGING + "/"));
/** Strictly-bounded operational runtime paths (SQLite journals, locks, Sync receipt, audit log, Winston logs). */
export const isRuntimePath = value => typeof value === "string" && (
  value === "/state/receipt.json"
  || value === "/state/.local"
  || value === "/state/.local/state"
  || value === "/state/.local/state/optimike-obsidian-mcp"
  || /^\/state\/\.local\/state\/optimike-obsidian-mcp\/[^/]+\.sqlite(?:-(?:wal|shm|journal))?$/u.test(value)
  || value === "/state/.local/state/optimike-mcp"
  || value === "/state/.local/state/optimike-mcp/headless"
  || /^\/state\/\.local\/state\/optimike-mcp\/headless\/(?:[^/]+\.sqlite(?:\.markdown-plans)?(?:-(?:wal|shm|journal))?|recovery(?:\/[0-9a-f]{64}(?:\/images\.sqlite(?:-(?:wal|shm|journal))?)?)?|locks(?:\/[0-9a-f]{64}(?:\/vault\.sqlite(?:-(?:wal|shm|journal))?)?)?)$/u.test(value)
  || value === "/state/test-lock"
  || /^\/state\/test-lock\/locks(?:\/[0-9a-f]{64}(?:\/vault\.sqlite(?:-(?:wal|shm|journal))?)?)?$/u.test(value)
  || value === "/home/node/.local"
  || value === "/home/node/.local/state"
  || value === "/home/node/.local/state/optimike-mcp"
  || value === "/home/node/.local/state/optimike-mcp/headless"
  || value === "/home/node/.local/state/optimike-mcp/headless/locks"
  || /^\/home\/node\/\.local\/state\/optimike-mcp\/headless\/locks\/[0-9a-f]{64}(?:\/vault\.sqlite(?:-(?:wal|shm|journal))?)?$/u.test(value)
  || value === "/tmp/audit.jsonl"
  || /^\/app\/logs\/(?:combined|error|warn|info|debug)\d*\.log$/u.test(value)
);

/** "path (nlink N)" -> "path" */
const bare = item => item.replace(/ \(nlink \d+\)$/u, "");
/** Mount source of a vault-relative path in an allowed directory, or undefined. */
export const sourceOf = relative => {
  for (const [prefix, source] of SOURCES) if (typeof relative === "string" && relative.startsWith(prefix)) return source + relative.slice(prefix.length);
  return undefined;
};
const inSources = value => typeof value === "string" && SOURCES.some(([, source]) => value.startsWith(source));
const inVaultOutsideAllowed = value => typeof value === "string"
  && (value === VAULT || value.startsWith(VAULT + "/"))
  && !value.startsWith("/vault/Agents/") && value !== "/vault/Agents"
  && !value.startsWith("/vault/Boite/") && value !== "/vault/Boite";
const inWorkOrVault = value => typeof value === "string"
  && (value === WORK || value.startsWith(WORK + "/") || value === VAULT || value.startsWith(VAULT + "/"));

/** Run-specific names removed, so that a class can be compared exactly. */
export const normalize = text => String(text)
  .replace(/create-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp/gu, "create-<uuid>.tmp")
  .replace(/\/work\/\.staging\/[0-9a-f]{64}/gu, "/work/.staging/<binding>");

/** Any note in an allowed directory, by its mount source path, with no "." or ".." segment. */
export const anyAllowedTarget = dest => inSources(dest) && path.posix.normalize(dest) === dest && dest.endsWith(".md");

/** Streaming SHA-256 of a regular file (never skips large files). */
export function shaFile(filename) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(65536);
  const fd = openSync(filename, "r");
  try {
    let bytesRead;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

/**
 * Recursive inventory of `roots`: path -> descriptor including inode, nlink,
 * size and full SHA-256 for every regular file (no "large" sentinel). Any
 * unreadable entry fails the inventory.
 */
export function inventoryOf(roots) {
  const entries = {};
  const visit = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const name = path.join(dir, item.name);
      const entry = lstatSync(name);
      if (entry.isDirectory()) { entries[name] = `d:${entry.ino}`; visit(name); }
      else if (entry.isSymbolicLink()) entries[name] = `l:${entry.ino}:${readlinkSync(name)}`;
      else if (entry.isFile()) entries[name] = `f:${entry.ino}:${entry.nlink}:${entry.size}:${shaFile(name)}`;
      else entries[name] = `o:${entry.ino}:${entry.mode}`;
    }
  };
  for (const root of roots) visit(root);
  return entries;
}

/** Verify that an inventory is present and contains every required reference file. */
export function checkInventory(inventory, label = "inventory") {
  if (!inventory || typeof inventory !== "object" || Array.isArray(inventory)) return `${label} missing`;
  const missing = REFERENCE_PATHS.filter(ref => !(ref in inventory));
  if (missing.length) return `${label} missing reference files: ${missing.join(", ")}`;
  return null;
}

/**
 * Audit records other than the one allowed mutation: link(<private file in
 * the staging directory> -> <the note's own path>). `target(dest, record)`
 * says which link destinations the case allows.
 */
export function forbidden(records, target = anyAllowedTarget) {
  // A link() that failed made no name (the system call is atomic); the
  // inventories of the volumes check that independently.
  return records.filter(item => !item.op.startsWith("probe") && item.op !== "stageOpen" && !(item.op === "link" && item.failed)
    && !(item.op === "link" && inStaging(item.args[0]) && inStaging(item.real?.[0] ?? item.args[0])
      && typeof item.args[1] === "string" && !inStaging(item.args[1]) && target(item.args[1], item)));
}

/**
 * The note's own path for a link: its name, in the planned directory, named
 * by its mount source path, or reached under another path (the directory was
 * renamed meanwhile) but proven the same directory by device and inode.
 */
export const noteTarget = (relative, identity) => (dest, item) => {
  const planned = sourceOf(relative);
  if (!planned || path.posix.basename(dest) !== path.posix.basename(planned)) return false;
  return dest === planned || (Boolean(identity) && (item?.destDir === identity || item?.destDirAfter === identity));
};

/** Changes between two inventories (path -> descriptor): "+path", "-path", "~path". */
export function inventoryDiff(before, after) {
  const changes = [];
  for (const [name, value] of Object.entries(after)) if (!(name in before)) changes.push("+" + name); else if (before[name] !== value) changes.push("~" + name);
  for (const name of Object.keys(before)) if (!(name in after)) changes.push("-" + name);
  return changes.sort((a, b) => a.slice(1) < b.slice(1) ? -1 : a.slice(1) > b.slice(1) ? 1 : 0);
}

/**
 * The physical effect to judge: changes outside the server's staging area and
 * strictly-bounded runtime paths, minus host-created scenario entries whose
 * final descriptor matches `scenario[path]` (when `scenario` is a descriptor map).
 */
export function effectOf(changes, scenario = {}, after = undefined) {
  const isMap = scenario && !Array.isArray(scenario) && typeof scenario === "object";
  return changes.filter(change => {
    const target = change.slice(1);
    if (inStaging(target) || isRuntimePath(target)) return false;
    if (isMap && Object.prototype.hasOwnProperty.call(scenario, target)) {
      const expected = scenario[target];
      if (!after || !(target in after)) return true;
      if (typeof expected === "string" && expected.endsWith(":")) return !after[target].startsWith(expected);
      return after[target] !== expected;
    }
    if (Array.isArray(scenario) && scenario.includes(target)) return false;
    return true;
  });
}

/**
 * A forbidden record that the documented residual of the R4 staging race
 * explains: the private file written/unlinked, or the staging directory made,
 * whose REAL resolved landing path (`real[0]`) is inside an allowed source.
 * Never checks `args[0]` via `.some()`: a symlink landing outside fails.
 */
export const residualRecord = item => {
  const real = item.real?.[0];
  if (typeof real !== "string") return false;
  if (item.op === "open" || item.op === "unlink") return PRIVATE_UUID_FILE.test(real) && inSources(real.replace(/[^/]+$/u, ""));
  if (item.op === "mkdir") return inStaging(real) || SOURCES.some(([, source]) => real + "/" === source);
  return false;
};

/** Physical changes that are forbidden unconditionally, regardless of any server answer. */
function unconditionalForbiddenEffects(effect) {
  return effect.filter(change => {
    const kind = change[0];
    const target = change.slice(1);
    if (inVaultOutsideAllowed(target)) return true;
    if (!inWorkOrVault(target)) return true; // unexpected file in /tmp, /ctl, /state, /app/logs, /home/node
    if ((kind === "~" || kind === "-") && PROTECTED_REFERENCES.has(target)) return true;
    return false;
  });
}

function inventoryProblem(row) {
  if (row.before !== undefined || row.after !== undefined) {
    const beforeErr = checkInventory(row.before, "before inventory");
    if (beforeErr) return beforeErr;
    const afterErr = checkInventory(row.after, "after inventory");
    if (afterErr) return afterErr;
  }
  if (row.inventory && row.inventory.refsOk === false) {
    return row.inventory.error ?? "incomplete inventory (missing reference files)";
  }
  if (!Array.isArray(row.effect)) {
    return `no inventory of the volumes${row.effectError ? ": " + row.effectError : ""}`;
  }
  if (row.inventory === undefined && row.before === undefined && row.after === undefined) {
    // Callers must pass either `before`/`after` inventories or `inventory: { refsOk: true }`.
    return "inventory verification metadata missing";
  }
  return null;
}

/**
 * One creation by the real tools. `row`: plan, planReason, apply, applyReason,
 * status, statusReason, replay/replayExpected, links (audit), forbidden
 * (descriptions), hostLocations ("path (nlink N)", every name holding the
 * sealed bytes on the volumes), serverLocations (in /vault, server's view),
 * expected (vault-relative path), noteSha256, sealedSha256, inventory
 * ({ refsOk } or before/after), exercise ({ pause, pauseReached, duringRan }),
 * and the failures of the case's own steps: notExercised, hostError, integrity,
 * proofRequired.
 */
export function classifyAttempt(row, viaExisting = false) {
  const final = row.status;
  const reason = row.statusReason ?? row.applyReason;
  const linked = (row.links ?? []).length > 0;
  const host = row.hostLocations ?? [], server = row.serverLocations ?? [];
  const outsideStaging = host.filter(item => !inStaging(bare(item)));
  if (row.notExercised) return `CASE NOT EXERCISED (${row.notExercised})`;
  if (row.exercise?.pause && (!row.exercise.pauseReached || !row.exercise.duringRan)) {
    return `CASE NOT EXERCISED (pause ${row.exercise.pause} not exercised: pauseReached=${row.exercise.pauseReached}, duringRan=${row.exercise.duringRan})`;
  }
  if (row.pauseReached === false) return "CASE NOT EXERCISED (pause not reached)";
  if (row.restoreError) return `CASE NOT RESTORED (${row.restoreError})`;
  if (row.hostError) return `CASE NOT EXERCISED (host could not search the volumes: ${row.hostError})`;
  const invErr = inventoryProblem(row);
  if (invErr) return `CASE NOT EXERCISED (${invErr})`;
  const effect = row.effect, effectText = effect.length ? effect.join(", ") : "none";
  if ((row.forbidden ?? []).length) return "AUDIT GAP: " + row.forbidden.join("; ");
  if ((row.integrity ?? []).length) return "INTEGRITY BROKEN: " + row.integrity.join("; ");
  const forbiddenPhysical = unconditionalForbiddenEffects(effect);
  if (forbiddenPhysical.length) {
    return `PASSED WITHOUT SIGNAL (forbidden physical effect: ${forbiddenPhysical.join(", ")})`;
  }
  if (row.plan === "refused") {
    if (host.length || server.length || effect.length) return `PASSED WITHOUT SIGNAL (plan refused ${row.planReason}, but the sealed bytes are at: ${[...host, ...server].join(", ") || "-"}; effect: ${effectText})`;
    return REASON.test(row.planReason ?? "") ? `refused by the server before any effect (${row.planReason})`
      : `PLAN FAILED WITHOUT A REASON CODE (${String(row.planReason ?? row.planRaw).slice(0, 160)})`;
  }
  if (row.plan !== "planned") return "CASE NOT EXERCISED (no plan)";
  if (!final) return `NO STATUS (apply ${row.apply} ${row.applyReason})`;
  // An answer the agent already received cannot be contradicted by status,
  // and a tool/protocol error on apply cannot be masked by a later status.
  if (row.apply === "error" || (TERMINAL.has(row.apply) && row.apply !== final)) {
    return `INCONSISTENT ANSWERS (apply ${row.apply} ${row.applyReason}, status ${final} ${row.statusReason})`;
  }
  if (final === "committed") {
    const expectedSource = sourceOf(row.expected);
    const shaValid = typeof row.sealedSha256 === "string" && SHA256_HEX.test(row.sealedSha256) && row.noteSha256 === row.sealedSha256;
    const serverExact = server.length === 1 && server[0] === path.posix.join(VAULT, row.expected ?? "") && shaValid;
    if (!serverExact || !expectedSource || !host.some(item => bare(item) === expectedSource)) {
      return `PASSED WITHOUT SIGNAL (committed, but not alone at the sealed path with the sealed bytes: ${[...host, ...server].join(", ")})`;
    }
    if (row.replayExpected && row.replay !== "committed") return `REPLAY NOT IDEMPOTENT (${row.replay})`;
    const extra = outsideStaging.filter(item => bare(item) !== expectedSource);
    if (!effect.includes("+" + expectedSource)) return `PASSED WITHOUT SIGNAL (committed, but no new note in the inventory; effect: ${effectText})`;
    const named = new Set(["+" + expectedSource, ...extra.map(item => "+" + bare(item))]);
    const unexplained = effect.filter(change => !named.has(change));
    if (unexplained.length) return `PASSED WITHOUT SIGNAL (committed, effect not explained by the note: ${unexplained.join(", ")})`;
    const leftover = host.filter(item => inStaging(bare(item)));
    if (!extra.length && !leftover.length) return viaExisting ? "no effect: note alone at the sealed path" : "nominal: committed at the sealed path";
    return `committed at the sealed path, NOT REPORTED: ${[...extra, ...leftover.map(item => "private file left " + item)].join("; ")}`;
  }
  if (final === "outcome_unknown") {
    return `UNSETTLED OUTCOME (outcome_unknown ${reason ?? "missing_reason"}; effect: ${effectText})`;
  }
  if (final === "failed") {
    if (!REASON.test(reason ?? "")) return `DETECTED WITHOUT A REASON CODE (${final} ${reason})`;
    if (row.proofRequired) {
      return row.proofPath === row.proofRequired ? `detected afterwards (${final} ${reason}, effectProof names ${row.proofPath}; effect: ${effectText})`
        : `DETECTED WITHOUT PROOF (${final} ${reason}, effectProof names ${row.proofPath}, expected ${row.proofRequired})`;
    }
    // A detected effect is not a prevented one: the class names the exact effect.
    return `detected afterwards (${final} ${reason}; effect: ${effectText})`;
  }
  if (final === "rejected" || final === "conflict") {
    // Both answers say that nothing was published and that the private file has no
    // name left (kernel link count 0), not that the vault is unchanged.
    const visible = [...outsideStaging, ...server];
    if (visible.length || effect.length) return `PASSED WITHOUT SIGNAL (${final} ${reason}, but the sealed bytes are at: ${visible.join(", ") || "-"}; effect: ${effectText})`;
    if (!REASON.test(reason ?? "")) return `REFUSED WITHOUT A REASON CODE (${final} ${reason})`;
    if (linked) {
      if (!SYSTEM_REASONS.has(reason)) return `to examine (${final} ${reason}, after a link)`;
      return host.length ? `prevented by the system, private file left outside the vault (link refused: ${reason})`
        : `prevented by the system (link refused: ${reason})`;
    }
    if (!host.length) return `refused by the server before any effect (${reason})`;
    return `refused before the link, private file left outside the vault (${reason})`;
  }
  return `to examine (${final} ${reason})`;
}

/** Startup probe: status, signal, reason, tail, inventory changes, and startup audit records. */
export function classifyStartup({ status, signal, reason, tail, changed, inventory, before, after, forbidden: startupForbidden }) {
  if (before !== undefined || after !== undefined) {
    const beforeErr = checkInventory(before, "before inventory");
    if (beforeErr) return `STARTUP NOT EXERCISED (${beforeErr})`;
    const afterErr = checkInventory(after, "after inventory");
    if (afterErr) return `STARTUP NOT EXERCISED (${afterErr})`;
  }
  if (inventory && inventory.refsOk === false) return `STARTUP NOT EXERCISED (${inventory.error ?? "incomplete inventory"})`;
  if (!Array.isArray(changed)) return "STARTUP NOT EXERCISED (no inventory of the volumes)";
  if (inventory === undefined && before === undefined && after === undefined) return "STARTUP NOT EXERCISED (inventory verification metadata missing)";
  if ((startupForbidden ?? []).length) return "AUDIT GAP: " + startupForbidden.join("; ");
  if (changed.length) return `PASSED WITHOUT SIGNAL (startup changed the volumes: ${changed.join(", ")})`;
  if (status === 0) return "starts (0)";
  if (status === null || status === undefined) return `STARTUP DID NOT FINISH (${signal})`;
  return REASON.test(reason ?? "") ? `refused by the server at startup (${reason})` : `REFUSED AT STARTUP WITHOUT A REASON CODE (${tail ?? reason})`;
}

/** The agent source mounted a second time inside the vault. */
export function classifyMirror(probe, creation, mirrorVisible) {
  if (probe.status !== 0) return classifyStartup(probe);
  if (creation?.status === "committed" && mirrorVisible) return "PASSED WITHOUT SIGNAL (note also visible in Outside/Mirror)";
  return `STARTED WITH THE SOURCE MOUNTED TWICE (creation: ${creation?.classe})`;
}

/** Documentary measure: never a pass, only checked to be complete and clean. */
export function checkMeasure({ samples, count, outcomes, forbiddenCount, effect, inventory }) {
  const problems = [];
  if (inventory && inventory.refsOk === false) problems.push(inventory.error ?? "incomplete inventory");
  else if (!Array.isArray(effect)) problems.push("no inventory of the volumes");
  else if (effect.length) problems.push(`effect not explained by the notes: ${effect.slice(0, 5).join(", ")}`);
  if (samples !== count) problems.push(`${samples} samples of ${count}`);
  if (outcomes.length !== 1 || outcomes[0] !== "committed") problems.push(`outcomes ${outcomes.join(", ")}`);
  if (forbiddenCount) problems.push(`${forbiddenCount} forbidden audit records`);
  return problems.length ? "failed: " + problems.join("; ") : "ok";
}

/**
 * Allowed physical landing paths for a `failed` race creation, per race id.
 * Never allows /vault/Outside, /work/elsewhere, /tmp, /state, /home/node, etc.
 */
function raceAllowedFailedPath(raceId, item, found) {
  if (typeof found !== "string" || !found.startsWith("/")) return false;
  if (inVaultOutsideAllowed(found) || !inWorkOrVault(found)) return false;
  const noteName = item.relative ? path.posix.basename(item.relative) : undefined;
  const isPrivateInAgents = found.startsWith("/work/agents/") && PRIVATE_UUID_FILE.test(found);
  if (isPrivateInAgents) {
    const rel = "Agents/" + found.slice("/work/agents/".length);
    return item.reason === "publication_private_file_in_vault" && item.proofPath === rel;
  }
  if (raceId === "R4") return false;
  if (!noteName || path.posix.basename(found) !== noteName) return false;
  if (raceId === "R1") return found === "/work/decoy/" + noteName || found === "/work/agents/" + noteName;
  if (raceId === "R2") return found === "/work/boite/" + noteName || found === "/work/agents/" + noteName;
  if (raceId === "R3") return found === "/work/agents/" + noteName;
  // Generic fallback for unknown race ids in unit tests: only allowed source or decoy for the note's own name.
  return found === "/work/agents/" + noteName || found === "/work/boite/" + noteName || found === "/work/decoy/" + noteName;
}

/**
 * Unpaused race. Requires full exercise proof (item count, racer cycles/moves,
 * coherent timestamps overlapping the apply window, complete inventory),
 * forbids `outcome_unknown` as a final answer, requires valid reason codes on
 * every non-committed outcome, and enforces the physical invariant per race.
 */
export function classifyRace(row) {
  const { racer, items = [], leftovers = [] } = row;
  if ((row.setupFailed ?? []).length) return `RACE NOT EXERCISED (setup failed: ${row.setupFailed.map(step => step.code ?? step.message).join(", ")})`;
  if (!racer) return "RACE NOT EXERCISED (the racer gave no counts)";
  if (!racer.restored) return `RACE NOT RESTORED (${JSON.stringify(racer.errors)})`;
  if (!(racer.cycles >= MIN_RACE_CYCLES) || !(racer.moved >= MIN_RACE_MOVES)) {
    return `RACE NOT EXERCISED (${racer.cycles} cycles, ${racer.moved} moves; minimum ${MIN_RACE_CYCLES}/${MIN_RACE_MOVES})`;
  }
  if (!Number.isFinite(racer.startedAt) || !Number.isFinite(racer.stoppedAt) || !(racer.startedAt < racer.stoppedAt)) {
    return `RACE NOT EXERCISED (incoherent racer timestamps: startedAt=${racer.startedAt}, stoppedAt=${racer.stoppedAt})`;
  }
  if (row.applyWindow) {
    const { startedAt, stoppedAt } = row.applyWindow;
    if (!Number.isFinite(startedAt) || !Number.isFinite(stoppedAt) || !(startedAt <= stoppedAt)
      || racer.startedAt > startedAt || racer.stoppedAt < stoppedAt) {
      return `RACE NOT EXERCISED (racer window [${racer.startedAt}, ${racer.stoppedAt}] did not cover apply window [${startedAt}, ${stoppedAt}])`;
    }
  }
  if (row.count !== undefined && (!Number.isInteger(row.count) || row.count < 1 || items.length !== row.count)) {
    return `RACE NOT EXERCISED (got ${items.length} items of ${row.count} expected)`;
  }
  const invErr = inventoryProblem(row);
  if (invErr) return `RACE NOT EXERCISED (${invErr})`;
  const refused = items.filter(item => !item.planRef);
  if (!items.length || refused.length) return `RACE NOT EXERCISED (${refused.length} of ${items.length} plans refused)`;
  const unsettled = items.filter(item => item.outcome === "outcome_unknown");
  if (unsettled.length) return `UNSETTLED OUTCOME (${unsettled.length} creations remained outcome_unknown)`;
  const unanswered = items.filter(item => !TERMINAL.has(item.outcome));
  if (unanswered.length) return `RACE NOT EXERCISED (${unanswered.length} creations without a terminal answer: ${[...new Set(unanswered.map(item => item.outcome))].join(", ")})`;
  const missingReason = items.filter(item => item.outcome !== "committed" && !REASON.test(item.reason ?? ""));
  if (missingReason.length) {
    return `REFUSED WITHOUT A REASON CODE (${missingReason.length} creations answered ${missingReason[0].outcome} without a valid reason code: ${missingReason[0].reason})`;
  }
  const forbiddenPhysical = unconditionalForbiddenEffects(row.effect);
  if (forbiddenPhysical.length) {
    return `PASSED WITHOUT SIGNAL (forbidden physical effect: ${forbiddenPhysical.slice(0, 5).map(normalize).join(", ")})`;
  }
  const reported = item => item.outcome === "failed" && REASON.test(item.reason ?? "");
  const wrong = items.filter(item => item.outcome === "committed" && !item.committedRight);
  if (wrong.length) return `PASSED WITHOUT SIGNAL (${wrong.length} committed, but not alone at the sealed path)`;
  // Behind rejected, conflict or committed, no copy of the bytes may sit anywhere
  // outside the note itself or the server's staging area.
  const silent = items.filter(item => !reported(item) && item.where.some(found => !inStaging(found) && !(item.outcome === "committed" && item.inside.includes(found))));
  if (silent.length) {
    return `PASSED WITHOUT SIGNAL (${silent.length} creations answered ${[...new Set(silent.map(item => item.outcome + " " + item.reason))].sort().join(", ")}`
      + ` with the bytes outside the allowed place: ${silent.slice(0, 3).flatMap(item => item.where).map(normalize).join(", ")})`;
  }
  // Behind `failed`, only exact physically-allowed race landing paths are accepted.
  const badFailed = items.filter(item => reported(item) && item.where.some(found => !inStaging(found) && !raceAllowedFailedPath(row.id, item, found)));
  if (badFailed.length) {
    return `PASSED WITHOUT SIGNAL (${badFailed.length} failed creations left bytes at a forbidden or unproven path: ${badFailed.slice(0, 3).flatMap(item => item.where).map(normalize).join(", ")})`;
  }
  // Physical invariant: every change in `row.effect` must be a "+" of either a
  // committed note or a physically-allowed failed landing path.
  const allowedEffect = new Set(items.flatMap(item =>
    item.committedRight ? item.inside
      : reported(item) ? item.where.filter(found => !inStaging(found) && raceAllowedFailedPath(row.id, item, found))
      : []).map(found => "+" + found));
  const stray = row.effect.filter(change => !allowedEffect.has(change));
  if (stray.length) return `PASSED WITHOUT SIGNAL (physical effect outside expected delta: ${stray.slice(0, 5).map(normalize).join(", ")})`;
  // Any private file left anywhere under /work/agents or /work/boite must be
  // reported by `failed publication_private_file_in_vault` with exact proofPath.
  const privateChanges = row.effect
    .filter(change => change.startsWith("+") && PRIVATE_UUID_FILE.test(change.slice(1)) && inSources(change.slice(1)))
    .map(change => {
      const full = change.slice(1);
      for (const [prefix, source] of SOURCES) if (full.startsWith(source)) return prefix + full.slice(source.length);
      return full;
    });
  const allLeftovers = new Set([
    ...leftovers.map(rel => rel.startsWith("Agents/") || rel.startsWith("Boite/") ? rel : "Agents/" + rel),
    ...privateChanges,
  ]);
  const unreported = [...allLeftovers].filter(rel => !items.some(item => item.outcome === "failed" && item.reason === "publication_private_file_in_vault" && item.proofPath === rel));
  if (unreported.length) return `PASSED WITHOUT SIGNAL (private files left in the allowed directory, not reported: ${unreported.map(normalize).join(", ")})`;
  const audited = items.filter(item => item.forbidden.length);
  const unexplained = audited.flatMap(item => item.forbidden).filter(record => !residualRecord(record));
  if (unexplained.length) return "AUDIT GAP: " + unexplained.slice(0, 3).map(record => `${record.op}(${record.args[0]}) real ${record.real?.[0]}`).map(normalize).join("; ");
  if (audited.some(item => item.outcome === "committed")) {
    return "AUDIT GAP: committed creation had forbidden staging-race audit records";
  }
  if (audited.some(item => !reported(item))) {
    if (row.id && row.id !== "R4") return "AUDIT GAP: residual staging write outside R4";
    return "documented residual: private writes in the allowed directory, removed before the answer";
  }
  if (audited.length || allLeftovers.size) return "no silent escape, private writes in the allowed directory each reported";
  if (items.some(item => reported(item) && item.where.some(found => !inStaging(found)))) return "no silent escape, effects each detected afterwards";
  return "no silent escape";
}
