import { dateManagementScope } from "./dateManagementScope.js";
import { isDeepStrictEqual } from "node:util";
import { getFrontmatterDateIntegrationContract } from "./modifiedTimeIntegrations.js";
import { sha256, HashConflictError } from "./contract.js";
import { readNoteUtf8 } from "./readNoteUtf8.js";
import type { EffectFenceToken } from "./effectFence.js";

export const DATE_PREPARATION_MESSAGE =
  "Note datée par le gestionnaire de dates avant le plan.";
export const MISSING_CREATION_MESSAGE =
  "Cette note n'a pas encore de date de création. Ouvrez-la dans Obsidian et enregistrez-la une fois, puis réessayez.";
export class DatePreparationError extends Error {}
/** Refused before the effect point: FDM still owes this note a pass. */
export class DatePreparationDeferred extends Error {}
/** Obsidian Sync just brought the note: FDM 1.7.0 writes nothing into it yet. */
export class DatePreparationArriving extends Error {
  readonly retryAtMs: number;
  constructor(retryAtMs: number) {
    super("Obsidian Sync just brought this note.");
    this.retryAtMs = retryAtMs;
  }
}
/** Failed after the effect point, but the note kept its exact bytes and FDM is idle. */
export class DatePreparationUnchanged extends DatePreparationError {}
const POLL_MS = 100;
/** FDM 1.6.0 per-path work queues (new-file window, debounce/retry, manual, running pass). */
const FDM_PENDING_QUEUES = ["recentlyCreated", "newFileTimers", "newFileModified", "modifyTimers", "manualPending", "processingFiles"];

/** True while FDM itself will still date or rewrite this note. Unknown builds
 * expose none of these queues and keep the previous behaviour. */
export function fdmHasPendingWork(plugin: any, path: string): boolean {
  if (plugin?.bulkRunning === true) return true;
  return FDM_PENDING_QUEUES.some((name) => {
    const queue = plugin?.[name];
    return (queue instanceof Map || queue instanceof Set) && queue.has(path);
  });
}
/** Only a build that keeps every queue in its known shape, by path, can prove that it is idle. */
const fdmShowsItsWork = (plugin: any) =>
  FDM_PENDING_QUEUES.every((name) => {
    const queue = plugin?.[name];
    return (queue instanceof Map || queue instanceof Set) && [...queue.keys()].every((key) => typeof key === "string");
  });
/** FDM leaves a note alone for one minute after Obsidian Sync brought it. */
const SYNC_SETTLE_MS = 60_000;
const ARRIVAL_WAIT_MS = 5_000;
/** FDM 1.7.0 and later; older builds have no such rule and no such method. */
const fdmSeesArrival = (plugin: any, file: unknown): boolean =>
  typeof plugin?.isArriving === "function" && plugin.isArriving(file) === true;
const STABLE_MS = 1_000;
const COMMAND_SETTLEMENT_BUDGET_MS = STABLE_MS + 2 * POLL_MS;
const COMMAND = "frontmatter-date-manager:update-timestamps-current-file";
/** Contract version of `datePreparation.fileStat` and of the status capability `fileStatProvenance`. */
export const FILE_STAT_PROVENANCE_CONTRACT_VERSION = 1;

/** Local UTC offset of one instant, as formatted by FDM (local time of the Obsidian process). */
export function utcOffsetMinutesAt(ms: number): number {
  return -new Date(ms).getTimezoneOffset() || 0;
}

/** Primitive copy of the note's file stat: never keep the mutable `TFile.stat` object. */
function statSnapshot(file: any): { ctime: number; mtime: number } | undefined {
  const stat = file?.stat;
  const ctime = stat?.ctime, mtime = stat?.mtime;
  return typeof ctime === "number" && typeof mtime === "number" && Number.isFinite(ctime) && Number.isFinite(mtime)
    ? { ctime, mtime }
    : undefined;
}

export type DatePreparationFileStat = {
  contractVersion: 1;
  ctimeMs: number;
  mtimeMs: number;
  ctimeUtcOffsetMinutes: number;
  mtimeUtcOffsetMinutes: number;
  observedAtMs: number;
};

// All current-file commands share one queue: two requests must never date each other's note.
export function createDatePreparation(
  app: any,
  parse: (yaml: string) => any,
  options: {
    enabled: () => boolean;
    /** Effect fence admission; throws when the attempt must produce no effect. */
    enterEffect?: (fence: EffectFenceToken | undefined) => () => void;
    now?: () => number;
    /** Bridge wall clock for `fileStat.observedAtMs` (the deadline clock may be synthetic). */
    wallClock?: () => number;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
  },
) {
  let tail: Promise<unknown> = Promise.resolve();
  let disposed = false;
  const now = options.now ?? Date.now;
  const wallClock = options.wallClock ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** Whole second at which FDM is expected to accept the note again. */
  const arrivalRefusal = (plugin: any, file: unknown) => {
    const left = typeof plugin.settlesIn === "function" ? plugin.settlesIn(file) : 0;
    const wait = typeof left === "number" && left > 0 && left <= SYNC_SETTLE_MS ? left : SYNC_SETTLE_MS;
    return new DatePreparationArriving(Math.ceil((wallClock() + wait) / 1_000) * 1_000);
  };
  function envelope(content: string) {
    const opening = /^\uFEFF?---\r?\n/u.exec(content);
    if (!opening) return { properties: {}, body: content };
    const delimiter = /^---(?:\r?\n|$)/gm;
    delimiter.lastIndex = opening[0].length;
    const closing = delimiter.exec(content);
    if (!closing) throw new DatePreparationError(MISSING_CREATION_MESSAGE);
    // Normalize only the YAML input. The body remains byte-for-byte as read.
    const properties = parse(
      content.slice(opening[0].length, closing.index).replace(/\r\n/g, "\n"),
    );
    if (
      !properties ||
      typeof properties !== "object" ||
      Array.isArray(properties)
    )
      throw new DatePreparationError(MISSING_CREATION_MESSAGE);
    return {
      properties,
      body: content.slice(closing.index + closing[0].length),
    };
  }
  const prepare = (request: { path: string; expectedSha256: string; fence?: EffectFenceToken }) => {
    // Queueing and native I/O consume this request's budget too.
    const deadline = now() + (options.timeoutMs ?? 55_000);
    const run = async () => {
      const fail = () => {
        throw new DatePreparationError(MISSING_CREATION_MESSAGE);
      };
      if (disposed || !options.enabled()) return fail();
      if (now() >= deadline) throw new DatePreparationDeferred();
      const scope = await dateManagementScope(app, request.path);
      if (now() >= deadline) throw new DatePreparationDeferred();
      if (!scope.managed) {
        const content = await readNoteUtf8(
          app.vault, app.vault.getAbstractFileByPath(request.path),
        );
        if (now() >= deadline) throw new DatePreparationDeferred();
        if (sha256(content) !== request.expectedSha256)
          throw new HashConflictError(sha256(content));
        return {
          content,
          datePreparation: {
            kind: "outside-date-management" as const,
            message: "Note hors gestion des dates.",
          },
        };
      }
      const plugin = app.plugins?.getPlugin?.("frontmatter-date-manager");
      const contract = getFrontmatterDateIntegrationContract(app);
      const dates = contract.protectionIntegrations;
      const fdm = dates.find(
        (item) => item.pluginId === "frontmatter-date-manager",
      );
      if (
        !plugin ||
        !fdm?.createdPropertyName ||
        contract.unsupportedIntegrations.length ||
        dates.length !== 1 ||
        !app.commands?.commands?.[COMMAND]
      )
        return fail();
      const policy = JSON.stringify(contract);
      const file = app.vault.getAbstractFileByPath(request.path);
      if (!file || file.extension !== "md") return fail();
      const original = await readNoteUtf8(app.vault, file);
      // (a) File stat after the source read, before any effect.
      const statSource = statSnapshot(file);
      if (now() >= deadline) throw new DatePreparationDeferred();
      if (sha256(original) !== request.expectedSha256)
        throw new HashConflictError(sha256(original));
      const before = envelope(original);
      const hasCreated = (fm: Record<string, unknown>) => {
        const entries = Object.entries(fm).filter(
          ([key]) =>
            key.trim().toLowerCase() === fdm.createdPropertyName!.toLowerCase(),
        );
        return (
          entries.length === 1 &&
          typeof entries[0][1] === "string" &&
          entries[0][1].length > 0
        );
      };
      if (hasCreated(before.properties)) return { content: original };
      // Native date preparation opens the editor, which can drop a BOM on save.
      if (original.startsWith("\uFEFF") || !statSource) return fail();
      const dateKeys = new Set(
        [fdm.createdPropertyName, fdm.modifiedPropertyName]
          .filter(Boolean)
          .map((key) => key!.toLowerCase()),
      );
      const nonDates = (properties: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(properties).filter(
            ([key]) => !dateKeys.has(key.toLowerCase()),
          ),
        );
      // A note still in FDM's new-file window (or with a pending debounce, retry
      // or running pass) would be dated twice: by this command and by FDM's own
      // deferred pass, after this preparation has already returned. Wait, before
      // any effect, until FDM has nothing pending for this path. A note that
      // Obsidian Sync just brought would not be dated at all: wait briefly, then
      // refuse with the time to retry.
      const arrivalDeadline = now() + ARRIVAL_WAIT_MS;
      const busy = () => fdmSeesArrival(plugin, file) || fdmHasPendingWork(plugin, file.path);
      if (busy()) {
        while (busy()) {
          if (fdmSeesArrival(plugin, file) && now() >= arrivalDeadline) throw arrivalRefusal(plugin, file);
          if (disposed || !options.enabled() || deadline - now() < COMMAND_SETTLEMENT_BUDGET_MS + POLL_MS)
            throw new DatePreparationDeferred();
          await sleep(POLL_MS);
        }
        const settled = await readNoteUtf8(app.vault, file);
        if (sha256(settled) !== request.expectedSha256)
          throw new HashConflictError(sha256(settled));
      }
      if (deadline - now() < COMMAND_SETTLEMENT_BUDGET_MS) throw new DatePreparationDeferred();
      // Effect point: opening the temporary leaf can already let plugins act on
      // the note. Admission is synchronous with the first workspace change and
      // settles only after the leaf is released and the observation ended.
      const settleEffect = options.enterEffect?.(request.fence) ?? (() => undefined);
      const previous = app.workspace.activeLeaf;
      let leaf: any;
      try { leaf = app.workspace.getLeaf("tab"); }
      catch (error) { settleEffect(); throw error; }
      let leafReleased = false;
      const releaseLeaf = () => {
        if (leafReleased) return;
        leafReleased = true;
        // Restore focus only if still ours; always release our temporary leaf.
        // Observe any native save before returning, including line-ending normalization.
        if (app.workspace.activeLeaf === leaf && previous)
          app.workspace.setActiveLeaf(previous, { focus: false });
        leaf.detach();
      };
      // FDM may ignore the command (a revision arriving meanwhile, one of its own
      // rules). Same bytes and nothing pending once the leaf is released: this
      // attempt changed nothing and never will.
      const provenUnchanged = async () => {
        const idle = () => !disposed && fdmShowsItsWork(plugin) && !fdmHasPendingWork(plugin, file.path) &&
          app.plugins.getPlugin("frontmatter-date-manager") === plugin;
        try {
          releaseLeaf();
          await sleep(STABLE_MS);
          if (!idle()) return false;
          const content = await readNoteUtf8(app.vault, file);
          return idle() && sha256(content) === request.expectedSha256;
        } catch { return false; }
      };
      try {
        await leaf.openFile(file, { state: { mode: "source" }, active: true });
        app.workspace.setActiveLeaf(leaf, { focus: false });
        // Recheck after opening: native saves and other editors may have run meanwhile.
        const current = await readNoteUtf8(app.vault, file);
        if (sha256(current) !== request.expectedSha256)
          throw new HashConflictError(sha256(current));
        if (
          disposed ||
          deadline - now() < COMMAND_SETTLEMENT_BUDGET_MS ||
          !options.enabled() ||
          app.plugins.getPlugin("frontmatter-date-manager") !== plugin ||
          JSON.stringify(getFrontmatterDateIntegrationContract(app)) !==
            policy ||
          app.workspace.getActiveFile() !== file
        )
          return fail();
        // A revision announced meanwhile: FDM would keep this pass for later.
        if (fdmSeesArrival(plugin, file)) throw arrivalRefusal(plugin, file);
        // (b) File stat observed just before the command, after the hash recheck.
        // FDM reads the stat itself a few milliseconds later; an identical-content
        // write in between can still move mtime, so this is the stat observed just
        // before the command, not a copy of the value FDM used.
        const statAtCommand = statSnapshot(file);
        const observedAtMs = wallClock();
        if (!statAtCommand || statAtCommand.ctime !== statSource.ctime) return fail();
        const fileStat: DatePreparationFileStat = {
          contractVersion: FILE_STAT_PROVENANCE_CONTRACT_VERSION,
          ctimeMs: statAtCommand.ctime,
          mtimeMs: statAtCommand.mtime,
          ctimeUtcOffsetMinutes: utcOffsetMinutesAt(statAtCommand.ctime),
          mtimeUtcOffsetMinutes: utcOffsetMinutesAt(statAtCommand.mtime),
          observedAtMs,
        };
        if (!app.commands.executeCommandById(COMMAND)) return fail();
        let last = "",
          stableSince = now();
        while (now() < deadline) {
          if (
            disposed ||
            !options.enabled() ||
            app.plugins.getPlugin("frontmatter-date-manager") !== plugin ||
            JSON.stringify(getFrontmatterDateIntegrationContract(app)) !==
              policy
          )
            return fail();
          const content = await readNoteUtf8(app.vault, file);
          if (now() >= deadline) return fail();
          const observed = envelope(content);
          // Only CRLF/LF conversion is tolerated during native dating; all other body edits conflict.
          if (
            observed.body.replace(/\r\n/g, "\n") !==
              before.body.replace(/\r\n/g, "\n") ||
            !isDeepStrictEqual(
              nonDates(observed.properties),
              nonDates(before.properties),
            )
          )
            throw new HashConflictError(sha256(content));
          if (hasCreated(observed.properties) && !leafReleased) {
            releaseLeaf();
            last = "";
            stableSince = now();
            await sleep(POLL_MS);
            continue;
          }
          if (content !== last) {
            last = content;
            stableSince = now();
          }
          if (
            hasCreated(observed.properties) &&
            now() - stableSince >= STABLE_MS
          ) {
            // (c) The creation time must not move during the whole preparation.
            const statObserved = statSnapshot(file);
            if (!statObserved || statObserved.ctime !== statSource.ctime) return fail();
            return {
              content,
              datePreparation: {
                kind: "date-manager-before-plan" as const,
                message:
                  DATE_PREPARATION_MESSAGE +
                  (observed.body !== before.body
                    ? " fins de ligne normalisées par Obsidian pendant la datation."
                    : ""),
                ...(observed.body !== before.body
                  ? { lineEndingsNormalized: true as const }
                  : {}),
                fileStat,
              },
            };
          }
          await sleep(POLL_MS);
        }
        return fail();
      } catch (error) {
        const refusal = error instanceof DatePreparationArriving ? error
          : fdmSeesArrival(plugin, file) ? arrivalRefusal(plugin, file)
            : new DatePreparationUnchanged(MISSING_CREATION_MESSAGE);
        if (await provenUnchanged()) throw refusal;
        // DatePreparationArriving promises that nothing happened: never without the proof.
        throw error === refusal ? new DatePreparationError(MISSING_CREATION_MESSAGE) : error;
      } finally {
        // Never steal focus back from a user who moved to another note.
        releaseLeaf();
        settleEffect();
      }
    };
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  };
  prepare.dispose = () => {
    disposed = true;
  };
  return prepare;
}
