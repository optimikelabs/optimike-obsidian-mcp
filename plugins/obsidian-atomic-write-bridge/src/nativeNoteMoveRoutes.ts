import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseLinktext, resolveSubpath, TFile, TFolder, type App, type EventRef } from "obsidian";
import { fileBeingEdited } from "../../shared/openEditors";
import { MAX_NOTE_BYTES, sha256 } from "./contract.js";
import { hasFoldedNameCollision, noteNameFoldKey } from "../../../src/services/noteNameRules.js";
import { choiceChanges, waitingLinks } from "./attractedLinks.js";
import { canvasReferences } from "./canvasReferences.js";
import { projectNoteLinks } from "./noteLinks.js";
import {
  NATIVE_MOVE_BASE_REFERENCES, NATIVE_MOVE_MAX_NEIGHBORS, NATIVE_MOVE_MAX_REFERENCES, isCanvasPath, nativeCitingPath, nativeMoveNeighborLimit, nativeNotePath, sealNativeMove,
  type NativeSemanticNote, type NativeMoveApply,
} from "../../../src/services/nativeNoteMoveContract.js";
import {
  NativeNoteMoveService, NativeMoveBeforeEffectConflict, NativeMoveBlockedByFile, NativeMoveUnsettled, linkCoverageRefusal, nativeMoveRefusal, type NativeMoveHost,
} from "./nativeNoteMove.js";
import { parseEffectFenceToken, type EffectFenceToken } from "./effectFence.js";

/** Obsidian rewrites the cards of a Canvas about half a second after `renameFile` returned. */
const CANVAS_UPDATE_WAIT_MS = 5_000;
const CANVAS_UPDATE_POLL_MS = 50;
const PREFIX = "/extensions/obsidian-atomic-write-bridge/native-note-move";
function body(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_native_request");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join("\0") !== keys.sort().join("\0") || record.contractVersion !== 1) {
    throw new Error("invalid_native_request");
  }
  return record;
}

/** The native preference currently has no public typed getter. Never assume its value. */
export function readNativeUpdateLinksPreference(vault: unknown): boolean | null {
  try {
    if (!vault || typeof vault !== "object") return null;
    const getConfig = Reflect.get(vault, "getConfig");
    if (typeof getConfig !== "function") return null;
    const value = Reflect.apply(getConfig, vault, ["alwaysUpdateLinks"]);
    return typeof value === "boolean" ? value : null;
  } catch { return null; }
}

export function createNativeNoteMoveRoutes(
  app: App,
  options: {
    binding: () => string; enabled: () => boolean; registerEvent: (event: EventRef) => void;
    /** Effect fence admission; throws when the attempt must produce no effect. */
    enterEffect?: (fence: EffectFenceToken | undefined) => () => void;
  },
) {
  const adapter = app.vault.adapter as { getBasePath?: () => string; exists?: (path: string) => Promise<boolean> };
  const configuredRoot = adapter.getBasePath?.();
  if (!configuredRoot || !app.metadataCache?.on || typeof adapter.exists !== "function") return undefined;
  const physicalRoot = realpathSync(configuredRoot);
  const binding = sha256(options.binding() + "\0native-note-move\0" + physicalRoot);
  const epoch = randomUUID();
  let resolved = 0;
  options.registerEvent(app.metadataCache.on("resolved", () => { resolved++; }));

  function physical(logical: string, absentLeaf = false): void {
    nativeCitingPath(logical);
    if (realpathSync(configuredRoot!) !== physicalRoot) throw new Error("physical_path_unsupported");
    let current = physicalRoot;
    const parts = logical.split("/");
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let stat;
      try { stat = lstatSync(current); }
      catch (error) {
        if (absentLeaf && (error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error("physical_path_unsupported");
      }
      if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory()) ||
          (i === parts.length - 1 && (!stat.isFile() || stat.nlink !== 1))) {
        throw new Error("physical_path_unsupported");
      }
    }
  }
  /** A sibling differing only by case or Unicode form is the same file on Windows/macOS: the destination is not free. */
  function foldedSibling(logical: string): boolean {
    const parts = logical.split("/");
    try { return hasFoldedNameCollision(parts.at(-1)!, readdirSync(path.join(physicalRoot, ...parts.slice(0, -1)))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  /** The parent is one of the folders this move creates, or it exists with this exact name. */
  function missingFolders(logical: string): string[] | null {
    const parts = logical.split("/").slice(0, -1);
    for (let depth = 0; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth + 1).join("/");
      const entry = app.vault.getAbstractFileByPath(folder);
      if (entry instanceof TFolder) continue;
      if (entry) return null;
      let siblings: string[];
      try { siblings = readdirSync(path.join(physicalRoot, ...parts.slice(0, depth))); } catch { return null; }
      // Same folder under another spelling, or one Obsidian does not know yet: never create beside it.
      if (siblings.some((name) => noteNameFoldKey(name) === noteNameFoldKey(parts[depth]))) return null;
      return parts.slice(depth).map((_, index) => parts.slice(0, depth + index + 1).join("/"));
    }
    return [];
  }
  /**
   * Obsidian loses work when it repairs the links of a file whose latest changes are still only in its editor: a Canvas
   * is reloaded without them, a note keeps its old link. A Canvas someone is looking at may gain a change at any moment.
   */
  function assertSettled(paths: readonly string[]): void {
    const edited = fileBeingEdited(app, paths);
    if (edited) throw new NativeMoveBlockedByFile("note_being_edited", edited);
    app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view as unknown as { file?: { path?: string } | null; containerEl?: HTMLElement };
      const open = view?.file?.path;
      if (!open || !paths.includes(open) || !isCanvasPath(open)) return;
      if (view.containerEl?.isShown?.() && view.containerEl.ownerDocument.hasFocus()) throw new NativeMoveBlockedByFile("note_being_edited", open);
    });
  }
  async function canvasesUpdated(plan: { sourcePath: string; notes: readonly { path: string }[] }): Promise<void> {
    const waiting = new Set(plan.notes.map((item) => item.path).filter(isCanvasPath));
    const until = Date.now() + CANVAS_UPDATE_WAIT_MS;
    while (waiting.size && Date.now() < until) {
      for (const canvas of waiting) {
        const entry = app.vault.getAbstractFileByPath(canvas);
        const cards = entry instanceof TFile ? canvasReferences(await app.vault.read(entry), {})?.cards : undefined;
        if (cards && !cards.some((card) => card.targetPath === plan.sourcePath)) waiting.delete(canvas);
      }
      if (waiting.size) await new Promise((resolve) => setTimeout(resolve, CANVAS_UPDATE_POLL_MS));
    }
  }
  function file(logical: string): TFile {
    nativeCitingPath(logical);
    const entry = app.vault.getAbstractFileByPath(logical);
    if (!(entry instanceof TFile) || entry.path !== logical) throw new Error("metadata_snapshot_unavailable");
    physical(logical);
    return entry;
  }
  async function note(logical: string, moved = false, maxReferences = NATIVE_MOVE_MAX_REFERENCES): Promise<NativeSemanticNote> {
    const most = isCanvasPath(logical) ? NATIVE_MOVE_BASE_REFERENCES : maxReferences;
    // Obsidian counts other kinds of files among those that cite a note; only these two are known to be repaired.
    if (!/\.(?:md|canvas)$/iu.test(logical)) throw new NativeMoveBlockedByFile("citing_file_unsupported", logical);
    const entry = file(logical);
    const beforeMtime = entry.stat.mtime;
    const beforeResolved = resolved;
    const content = await app.vault.read(entry);
    if (isCanvasPath(logical) && Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) throw new NativeMoveBlockedByFile("citing_file_unsupported", logical);
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) throw new Error("metadata_snapshot_unavailable");
    if (entry.path !== logical || entry.stat.mtime !== beforeMtime) throw new NativeMoveUnsettled();
    const metadata = app.metadataCache;
    // Its own link to itself is not a file that cites it.
    const toItself = moved && metadata.resolvedLinks[logical]?.[logical] ? 1 : 0;
    const cache = metadata.getFileCache(entry);
    if (!cache) throw new Error("metadata_snapshot_unavailable");
    const links = projectNoteLinks({
      sourcePath: logical, cacheAvailable: true, links: cache.links ?? [], embeds: cache.embeds ?? [],
      frontmatterLinks: cache?.frontmatterLinks ?? [], resolvedLinks: metadata.resolvedLinks,
      unresolvedLinks: metadata.unresolvedLinks, limit: most + toItself,
      parseLinktext,
      resolveLink: (link, source) => metadata.getFirstLinkpathDest(link, source)?.path ?? null,
      validateSubpath: (targetPath, subpath) => {
        const target = app.vault.getAbstractFileByPath(targetPath);
        if (!(target instanceof TFile)) return { status: "unknown", reason: "target_file_unavailable" };
        const targetCache = metadata.getFileCache(target);
        if (!targetCache) return { status: "unknown", reason: "target_cache_unavailable" };
        const value = resolveSubpath(targetCache, subpath);
        return value ? { status: "valid", type: value.type } : { status: "invalid" };
      },
    });
    if (resolved !== beforeResolved) throw new NativeMoveUnsettled();
    if (moved && links.coverage.backlinks.total - toItself > NATIVE_MOVE_MAX_NEIGHBORS) throw new Error("move_neighborhood_limit");
    const refusal = links.outgoing.length > most || links.unresolved.length > most
      ? "move_reference_limit" : linkCoverageRefusal(links.coverage);
    if (refusal === "move_reference_limit") throw new NativeMoveBlockedByFile(isCanvasPath(logical) ? "citing_file_unsupported" : refusal, logical);
    if (refusal) throw new Error(refusal);
    if (isCanvasPath(logical)) {
      const canvas = canvasReferences(content, metadata.resolvedLinks[logical] ?? {});
      if (!canvas) throw new NativeMoveBlockedByFile("citing_file_unsupported", logical);
      const references = [...canvas.cards, ...canvas.links];
      if (references.length > most) throw new NativeMoveBlockedByFile("citing_file_unsupported", logical);
      return { path: logical, sha256: sha256(content), references, backlinks: links.backlinks, unresolved: links.unresolved };
    }
    return { path: logical, sha256: sha256(content),
      references: links.outgoing.map((link) => ({ kind: link.kind,
        targetPath: link.resolution.status === "resolved" ? link.resolution.targetPath : null,
        unresolvedPath: link.resolution.status === "unresolved" ? link.linkPath : null,
        subpath: link.subpath,
        anchor: link.subpathValidation.status === "valid" ? "valid:" + link.subpathValidation.type : link.subpathValidation.status,
      })), backlinks: links.backlinks, unresolved: links.unresolved };
  }
  /**
   * Files that cite another note of the name this one leaves or takes, by a link Obsidian may write again. When the name is
   * left, a short link often stays as it is; undoing the move takes the name again and changes it, so its text is kept too.
   */
  function attracted(sourcePath: string, destinationPath: string): string[] {
    const moved = [sourcePath, destinationPath], names = new Set(moved.map((item) => path.posix.basename(item).toLowerCase()));
    const homonyms = app.vault.getMarkdownFiles().map((item) => item.path)
      .filter((item) => item !== sourcePath && names.has(path.posix.basename(item).toLowerCase()));
    if (!homonyms.length) return [];
    const metadata = app.metadataCache as typeof app.metadataCache & { iterateRefsForFile?: (file: TFile, visit: (ref: { link: string }) => void) => void };
    return Object.entries(metadata.resolvedLinks).filter(([citing, targets]) => {
      if (citing === sourcePath || !homonyms.some((item) => targets[item])) return false;
      const entry = app.vault.getAbstractFileByPath(citing);
      if (!(entry instanceof TFile)) return false;
      const links: string[] = [], cache = metadata.getFileCache(entry);
      if (!isCanvasPath(citing) && cache) links.push(...[...cache.links ?? [], ...cache.embeds ?? [], ...cache.frontmatterLinks ?? []].map((item) => item.link));
      // The links written in the cards of a Canvas have no public reader. Unreadable links: one file too many is announced.
      else if (isCanvasPath(citing) && typeof metadata.iterateRefsForFile === "function") metadata.iterateRefsForFile(entry, (item) => { links.push(item.link); });
      else return true;
      return links.some((link) => {
        const linkPath = parseLinktext(link).path, target = metadata.getFirstLinkpathDest(linkPath, citing)?.path;
        return target !== undefined && target !== sourcePath && choiceChanges(linkPath, citing, target, moved);
      });
    }).map(([citing]) => citing);
  }
  const host: NativeMoveHost = {
    binding: () => binding, enabled: options.enabled,
    preference: () => readNativeUpdateLinksPreference(app.vault),
    clock: () => ({ epoch, resolved }),
    absent: async (logical) => {
      physical(logical, true);
      return app.vault.getAbstractFileByPath(logical) === null && !(await adapter.exists!(logical)) && !foldedSibling(logical);
    },
    missingFolders, assertSettled,
    note, attracted,
    rename: async (plan, fence, renamed) => {
      const fresh: NativeSemanticNote[] = [];
      try {
        for (const item of plan.notes) fresh.push(await note(item.path, item.path === plan.sourcePath));
        const checked = sealNativeMove({ ...plan, notes: fresh, updateLinks: host.preference() as boolean });
        if (checked.preconditionDigest !== plan.preconditionDigest || !(await host.absent(plan.destinationPath)) ||
            attracted(plan.sourcePath, plan.destinationPath).some((item) => !plan.notes.some((known) => known.path === item))) {
          throw new NativeMoveBeforeEffectConflict();
        }
      } catch { throw new NativeMoveBeforeEffectConflict(); }
      const source = file(plan.sourcePath);
      const folders = host.missingFolders(plan.destinationPath);
      if (!host.enabled() || host.preference() !== plan.updateLinks || folders?.join("\n") !== (plan.createsFolders ?? []).join("\n")) {
        throw new NativeMoveBeforeEffectConflict();
      }
      const paths = plan.notes.map((item) => item.path);
      host.assertSettled(paths);
      physical(plan.sourcePath); physical(plan.destinationPath, true);
      const barrier = host.clock();
      // Effect point: the fence admits the attempt in the same tick that starts renameFile.
      let settleEffect: (() => void) | undefined;
      // Only empty folders are removed, and only those this move announced and created.
      const removeFolders = async () => { for (const folder of [...folders].reverse()) try { await app.vault.adapter.rmdir(folder, false); } catch { /* Used or absent. */ } };
      try { settleEffect = options.enterEffect?.(fence); }
      catch { throw new NativeMoveBeforeEffectConflict(); }
      // This is a native rename, not an atomic source-content CAS or an OS-wide directory lock.
      try {
        if (folders.length) {
          try {
            for (const folder of folders) await app.vault.createFolder(folder);
            // Creating folders took time: the same refusals as above still precede the rename.
            host.assertSettled(paths);
            if (source.path !== plan.sourcePath || !(await host.absent(plan.destinationPath))) throw new NativeMoveBeforeEffectConflict();
          } catch (error) {
            await removeFolders();
            throw error instanceof NativeMoveBlockedByFile ? error : new NativeMoveBeforeEffectConflict();
          }
        }
        try { await app.fileManager.renameFile(source, plan.destinationPath); }
        catch (error) { if (source.path === plan.sourcePath) await removeFolders(); throw error; }
        renamed?.();
        await canvasesUpdated(plan);
      }
      finally { settleEffect?.(); }
      if (source.path !== plan.destinationPath || app.vault.getAbstractFileByPath(plan.sourcePath) !== null) {
        throw new Error("native_move_result_unproven");
      }
      physical(plan.destinationPath);
      return { afterSha256: sha256(await app.vault.read(source)), barrier,
        sameFile: () => app.vault.getAbstractFileByPath(plan.destinationPath) === source };
    },
  };
  const service = new NativeNoteMoveService(host);
  function mount(api: { addRoute: (route: string) => { post: (handler: (req: any, res: any) => Promise<void>) => unknown } }) {
    const install = (suffix: string, handler: (value: unknown) => Promise<unknown>) => {
      api.addRoute(PREFIX + suffix).post(async (req, res) => {
        try { res.status(200).json(await handler(req?.body)); }
        catch (error) { res.status(400).json(nativeMoveRefusal(error)); }
      });
    };
    install("/preflight", async (value) => {
      const keys = ["contractVersion", "sourcePath", "destinationPath"];
      const named = !!value && typeof value === "object" && (value as Record<string, unknown>).maxNeighbors !== undefined;
      const r = body(value, named ? [...keys, "maxNeighbors"] : keys);
      if (named && !Number.isSafeInteger(r.maxNeighbors)) throw new Error("invalid_native_request");
      return service.preflight(nativeNotePath(r.sourcePath), nativeNotePath(r.destinationPath), nativeMoveNeighborLimit(r.maxNeighbors));
    });
    // A route of its own: a field added to the preflight would be refused by the servers that check its exact shape.
    install("/waiting", async (value) => ({ contractVersion: 1,
      links: waitingLinks(app.metadataCache.unresolvedLinks, nativeNotePath(body(value, ["contractVersion", "destinationPath"]).destinationPath)) }));
    install("/apply", async (value) => {
      const keys = ["contractVersion", "operationId", "sourcePath", "destinationPath", "bindingFingerprint", "preconditionDigest"];
      const fenced = !!value && typeof value === "object" && (value as Record<string, unknown>).fence !== undefined;
      const r = body(value, fenced ? [...keys, "fence"] : keys);
      if (fenced) {
        try { r.fence = parseEffectFenceToken(r.fence); } catch { throw new Error("invalid_native_request"); }
      }
      return service.apply(r as unknown as NativeMoveApply);
    });
    install("/status", async (value) => {
      const r = body(value, ["contractVersion", "operationId", "preconditionDigest"]);
      if (typeof r.operationId !== "string" || !/^[a-f0-9-]{36}$/u.test(r.operationId) ||
          typeof r.preconditionDigest !== "string" || !/^[a-f0-9]{64}$/u.test(r.preconditionDigest)) throw new Error("invalid_native_request");
      return service.status(r.operationId, r.preconditionDigest);
    });
  }
  return { mount, capabilities: () => ({ supported: true, enabled: host.enabled(),
    preferenceReadable: host.preference() !== null, bindingFingerprint: binding,
    createsFolders: true, movesCanvasCards: true, waitingLinks: true, maxNeighbors: NATIVE_MOVE_MAX_NEIGHBORS, persistentBackendReceipts: false, graphScope: "sealed_neighborhood_only" }) };
}
