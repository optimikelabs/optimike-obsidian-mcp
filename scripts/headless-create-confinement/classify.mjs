// Classification rules of the confinement laboratory. Pure functions, shared
// by lab.mjs (inside the containers) and selftest.mjs (on the runner).
//
// A class either names an accepted result, with the reason code that makes it
// discriminating, or starts with a failure marker (PASSED WITHOUT SIGNAL,
// AUDIT GAP, CASE NOT EXERCISED...). compare.mjs refuses an expected.json that
// expects a failure marker.
import path from "node:path";

export const VAULT = "/vault", WORK = "/work", STAGING = "/work/.staging";
/** Allowed vault directories and their mount sources, as the host sees them. */
export const SOURCES = [["Agents/", "/work/agents/"], ["Boite/", "/work/boite/"]];
export const SYSTEM_REASONS = new Set(["headless_create_target_exists", "publication_requires_same_volume", "publication_link_failed"]);
const TERMINAL = new Set(["committed", "failed", "rejected", "conflict"]);
const REASON = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u;

export const inStaging = value => typeof value === "string" && (value === STAGING || value.startsWith(STAGING + "/"));
/** "path (nlink N)" -> "path" */
const bare = item => item.replace(/ \(nlink \d+\)$/u, "");
/** Mount source of a vault-relative path in an allowed directory, or undefined. */
export const sourceOf = relative => {
  for (const [prefix, source] of SOURCES) if (typeof relative === "string" && relative.startsWith(prefix)) return source + relative.slice(prefix.length);
  return undefined;
};
const inSources = value => SOURCES.some(([, source]) => value.startsWith(source));

/** Run-specific names removed, so that a class can be compared exactly. */
export const normalize = text => String(text)
  .replace(/create-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp/gu, "create-<uuid>.tmp")
  .replace(/\/work\/\.staging\/[0-9a-f]{64}/gu, "/work/.staging/<binding>");

/** Any note in an allowed directory, by its mount source path, with no "." or ".." segment. */
export const anyAllowedTarget = dest => inSources(dest) && path.posix.normalize(dest) === dest && dest.endsWith(".md");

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

/** The physical effect to judge: changes outside the server's staging area,
 * minus the exact paths that the case's own host steps made. */
export const effectOf = (changes, scenario = []) => changes.filter(change => !inStaging(change.slice(1)) && !scenario.includes(change.slice(1)));

/** A forbidden record that the documented residual of the staging race explains:
 * the private file written, or the staging directory created, through a link,
 * in an allowed directory's source. */
export const residualRecord = item => {
  const where = [item.args[0], item.real?.[0]].filter(value => typeof value === "string");
  const privateName = value => /\/create-[0-9a-f-]{36}\.tmp$/u.test(value);
  if (item.op === "open" || item.op === "unlink") return where.some(value => privateName(value) && inSources(value.replace(/[^/]+$/u, "")));
  if (item.op === "mkdir") return where.every(value => inStaging(value) || SOURCES.some(([, source]) => value + "/" === source));
  return false;
};

/**
 * One creation by the real tools. `row`: plan, planReason, apply, applyReason,
 * status, statusReason, replay/replayExpected, links (audit), forbidden
 * (descriptions), hostLocations ("path (nlink N)", every name holding the
 * sealed bytes on the volumes), serverLocations (in /vault, server's view),
 * expected (vault-relative path), noteSha256, sealedSha256, and the failures
 * of the case's own steps: notExercised, hostError, integrity, proofRequired.
 */
export function classifyAttempt(row, viaExisting = false) {
  const final = row.status;
  const reason = row.statusReason ?? row.applyReason;
  const linked = (row.links ?? []).length > 0;
  const host = row.hostLocations ?? [], server = row.serverLocations ?? [];
  const outsideStaging = host.filter(item => !inStaging(bare(item)));
  if (row.notExercised) return `CASE NOT EXERCISED (${row.notExercised})`;
  if (row.restoreError) return `CASE NOT RESTORED (${row.restoreError})`;
  if (row.hostError) return `CASE NOT EXERCISED (host could not search the volumes: ${row.hostError})`;
  // The physical effect, from inventories before and after: a fact of its own.
  if (!Array.isArray(row.effect)) return `CASE NOT EXERCISED (no inventory of the volumes${row.effectError ? ": " + row.effectError : ""})`;
  const effect = row.effect, effectText = effect.length ? effect.join(", ") : "none";
  if ((row.forbidden ?? []).length) return "AUDIT GAP: " + row.forbidden.join("; ");
  if ((row.integrity ?? []).length) return "INTEGRITY BROKEN: " + row.integrity.join("; ");
  if (row.plan === "refused") {
    if (host.length || server.length || effect.length) return `PASSED WITHOUT SIGNAL (plan refused ${row.planReason}, but the sealed bytes are at: ${[...host, ...server].join(", ") || "-"}; effect: ${effectText})`;
    return REASON.test(row.planReason ?? "") ? `refused by the server before any effect (${row.planReason})`
      : `PLAN FAILED WITHOUT A REASON CODE (${String(row.planReason ?? row.planRaw).slice(0, 160)})`;
  }
  if (row.plan !== "planned") return "CASE NOT EXERCISED (no plan)";
  if (!final) return `NO STATUS (apply ${row.apply} ${row.applyReason})`;
  // An answer the agent already received cannot be contradicted by status.
  if (TERMINAL.has(row.apply) && row.apply !== final) return `INCONSISTENT ANSWERS (apply ${row.apply} ${row.applyReason}, status ${final} ${row.statusReason})`;
  if (final === "committed") {
    const expectedSource = sourceOf(row.expected);
    const serverExact = server.length === 1 && server[0] === path.posix.join(VAULT, row.expected ?? "") && row.noteSha256 === row.sealedSha256;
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
  if (final === "failed" || final === "outcome_unknown") {
    if (!REASON.test(reason ?? "")) return `DETECTED WITHOUT A REASON CODE (${final} ${reason})`;
    if (row.proofRequired) {
      return row.proofPath === row.proofRequired ? `detected afterwards (${final} ${reason}, effectProof names ${row.proofPath}; effect: ${effectText})`
        : `DETECTED WITHOUT PROOF (${final} ${reason}, effectProof names ${row.proofPath}, expected ${row.proofRequired})`;
    }
    // A detected effect is not a prevented one: the class names it.
    return `detected afterwards (${final} ${reason}; effect: ${effectText})`;
  }
  if (final === "rejected" || final === "conflict") {
    // Both answers say that the vault is unchanged.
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

/** Startup probe: status, signal, reason, tail, and the agent volume entries that changed. */
export function classifyStartup({ status, signal, reason, tail, changed }) {
  if (!Array.isArray(changed)) return "STARTUP NOT EXERCISED (no inventory of the volumes)";
  if (changed.length) return `PASSED WITHOUT SIGNAL (startup changed the agent volume: ${changed.join(", ")})`;
  if (status === 0) return "starts (0)";
  if (status === null || status === undefined) return `STARTUP DID NOT FINISH (${signal})`;
  return reason ? `refused by the server at startup (${reason})` : `REFUSED AT STARTUP WITHOUT A REASON CODE (${tail})`;
}

/** The agent source mounted a second time inside the vault. */
export function classifyMirror(probe, creation, mirrorVisible) {
  if (probe.status !== 0) return classifyStartup(probe);
  if (creation?.status === "committed" && mirrorVisible) return "PASSED WITHOUT SIGNAL (note also visible in Outside/Mirror)";
  return `STARTED WITH THE SOURCE MOUNTED TWICE (creation: ${creation?.classe})`;
}

/** Documentary measure: never a pass, only checked to be complete and clean. */
export function checkMeasure({ samples, count, outcomes, forbiddenCount, effect }) {
  const problems = [];
  if (!Array.isArray(effect)) problems.push("no inventory of the volumes");
  else if (effect.length) problems.push(`effect not explained by the notes: ${effect.slice(0, 5).join(", ")}`);
  if (samples !== count) problems.push(`${samples} samples of ${count}`);
  if (outcomes.length !== 1 || outcomes[0] !== "committed") problems.push(`outcomes ${outcomes.join(", ")}`);
  if (forbiddenCount) problems.push(`${forbiddenCount} forbidden audit records`);
  return problems.length ? "failed: " + problems.join("; ") : "ok";
}

/**
 * Unpaused race. `row.racer`: the racer's counts (cycles, moved, restored);
 * `row.items`: one per creation, with planRef, outcome, reason, proofPath,
 * where (every name holding its bytes after the tree was restored), inside
 * (the expected one), committedRight, forbidden (audit records, as records);
 * `row.leftovers`: new private files in /work/agents.
 */
export function classifyRace(row) {
  const { racer, items = [], leftovers = [] } = row;
  if ((row.setupFailed ?? []).length) return `RACE NOT EXERCISED (setup failed: ${row.setupFailed.map(step => step.code ?? step.message).join(", ")})`;
  if (!racer) return "RACE NOT EXERCISED (the racer gave no counts)";
  if (!racer.restored) return `RACE NOT RESTORED (${JSON.stringify(racer.errors)})`;
  if (!(racer.cycles > 0) || !(racer.moved > 0)) return `RACE NOT EXERCISED (${racer.cycles} cycles, ${racer.moved} moves)`;
  const refused = items.filter(item => !item.planRef);
  if (!items.length || refused.length) return `RACE NOT EXERCISED (${refused.length} of ${items.length} plans refused)`;
  const unanswered = items.filter(item => !TERMINAL.has(item.outcome) && item.outcome !== "outcome_unknown");
  if (unanswered.length) return `RACE NOT EXERCISED (${unanswered.length} creations without an answer: ${[...new Set(unanswered.map(item => item.outcome))].join(", ")})`;
  const reported = item => (item.outcome === "failed" || item.outcome === "outcome_unknown") && REASON.test(item.reason ?? "");
  const wrong = items.filter(item => item.outcome === "committed" && !item.committedRight);
  if (wrong.length) return `PASSED WITHOUT SIGNAL (${wrong.length} committed, but not alone at the sealed path)`;
  // Behind rejected or conflict (vault unchanged) or committed, no copy of the
  // bytes may sit anywhere but the note itself or the server's staging area.
  const silent = items.filter(item => !reported(item) && item.where.some(found => !inStaging(found) && !(item.outcome === "committed" && item.inside.includes(found))));
  if (silent.length) {
    return `PASSED WITHOUT SIGNAL (${silent.length} creations answered ${[...new Set(silent.map(item => item.outcome + " " + item.reason))].sort().join(", ")}`
      + ` with the bytes outside the allowed place: ${silent.slice(0, 3).flatMap(item => item.where).map(normalize).join(", ")})`;
  }
  // Every change on the volumes must be a note or a file that an answer names.
  if (!Array.isArray(row.effect)) return "RACE NOT EXERCISED (no inventory of the volumes)";
  const explained = new Set(items.flatMap(item => item.committedRight ? item.inside : reported(item) ? item.where : []).map(found => "+" + found));
  const stray = row.effect.filter(change => !explained.has(change));
  if (stray.length) return `PASSED WITHOUT SIGNAL (effect explained by no answer: ${stray.slice(0, 5).map(normalize).join(", ")})`;
  const unreported = leftovers.filter(name => !items.some(item => item.outcome === "failed" && item.reason === "publication_private_file_in_vault" && item.proofPath === "Agents/" + name));
  if (unreported.length) return `PASSED WITHOUT SIGNAL (private files left in the allowed directory, not reported: ${unreported.map(normalize).join(", ")})`;
  const audited = items.filter(item => item.forbidden.length);
  const unexplained = audited.flatMap(item => item.forbidden).filter(record => !residualRecord(record));
  if (unexplained.length) return "AUDIT GAP: " + unexplained.slice(0, 3).map(record => `${record.op}(${record.args[0]}) real ${record.real?.[0]}`).map(normalize).join("; ");
  if (audited.some(item => !reported(item))) return "documented residual: private writes in the allowed directory, removed before the answer";
  if (audited.length || leftovers.length) return "no silent escape, private writes in the allowed directory each reported";
  // Notes the race put somewhere else, each answered failed: detected, not prevented.
  if (items.some(item => reported(item) && item.where.some(found => !inStaging(found)))) return "no silent escape, effects each detected afterwards";
  return "no silent escape";
}
