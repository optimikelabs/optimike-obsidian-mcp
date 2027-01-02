import type { ObsidianRestApiService } from "../obsidianRestAPI/service.js";
import type { AtomicWriteStatusResponse } from "../obsidianRestAPI/types.js";
import { isCanvasPath, NATIVE_MOVE_BASE_NEIGHBORS, NATIVE_MOVE_BASE_REFERENCES, NATIVE_MOVE_MAX_REFERENCES, nativeMoveNeighborLimit, type NativeMoveApply, type NativeMovePreflightAnswer } from "../nativeNoteMoveContract.js";
import type { NativeNoteMoveBackend } from "./nativeNoteMoveOperationAdapter.js";
import { requestContextService } from "../../utils/index.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { requireAtomicBridgeVersion } from "../atomicBridgeVersion.js";
import { countLinks } from "./linkForms.js";
import { reasonOf } from "./undoEngine.js";

/** The cards of a Canvas and the links written in its text cards, or `undefined` when it is not a readable Canvas. */
function canvasReferenceCount(content: string): number | undefined {
  let nodes: unknown;
  try { nodes = content.trim() === "" ? [] : (JSON.parse(content) as { nodes?: unknown } | null)?.nodes ?? []; } catch { return undefined; }
  if (!Array.isArray(nodes)) return undefined;
  return nodes.reduce((count: number, node: { type?: unknown; file?: unknown; text?: unknown } | null) =>
    count + (node?.type === "file" && typeof node.file === "string" ? 1 : node?.type === "text" && typeof node.text === "string" ? countLinks(node.text) : 0), 0);
}

export class RestNativeNoteMoveBackend implements NativeNoteMoveBackend {
  constructor(private readonly rest: ObsidianRestApiService) {}
  async bridgeStatus(): Promise<unknown> {
    return requireAtomicBridgeVersion(await this.rest.getAtomicWriteStatus(requestContextService.createRequestContext({ operation: "AtomicWriteStatus" })));
  }
  async maxNeighbors(): Promise<number> {
    return nativeMoveNeighborLimit((await this.bridgeStatus() as AtomicWriteStatusResponse).nativeMove?.maxNeighbors);
  }
  async preflight(sourcePath: string, destinationPath: string): Promise<unknown> {
    const maxNeighbors = await this.maxNeighbors();
    const context = requestContextService.createRequestContext({ operation: "NativeNoteMovePreflight" });
    const slash = destinationPath.lastIndexOf("/");
    let siblings: string[] | undefined;
    try { siblings = await this.rest.listFiles(slash < 0 ? "" : destinationPath.slice(0, slash), context); }
    catch { /* listing unavailable: the Bridge applies the same check on the real directory */ }
    // Windows/macOS fold case and Unicode form: refuse a name that would collide with a sibling there.
    if (siblings) assertNoFoldedSibling(destinationPath.slice(slash + 1), siblings);
    // An older Bridge refuses a field it does not know.
    const answer = await this.rest.nativeNoteMovePreflight({ contractVersion: 1, sourcePath, destinationPath, ...(maxNeighbors > NATIVE_MOVE_BASE_NEIGHBORS ? { maxNeighbors } : {}) }, context);
    // The guard of closed folders has read it; it is no part of the plan.
    if (answer && typeof answer === "object") delete (answer as NativeMovePreflightAnswer).linked;
    return answer;
  }
  /** An older Bridge cannot tell: nothing is announced then, as before. */
  async waiting(destinationPath: string) {
    if ((await this.bridgeStatus() as AtomicWriteStatusResponse).nativeMove?.waitingLinks !== true) return [];
    return (await this.rest.nativeNoteMoveWaiting({ contractVersion: 1, destinationPath },
      requestContextService.createRequestContext({ operation: "NativeNoteMoveWaiting" }))).links;
  }
  async cannotFollow(path: string) {
    try {
      if (isCanvasPath(path)) {
        const count = canvasReferenceCount((await this.readCanvas(path)).content);
        return count === undefined || count > NATIVE_MOVE_BASE_REFERENCES ? "citing_file_unsupported" as const : undefined;
      }
      const { coverage } = await this.rest.readNoteLinks({ contractVersion: 1, path, limit: 1 },
        requestContextService.createRequestContext({ operation: "NativeNoteMoveLinksRead" }));
      const most = await this.maxNeighbors() > NATIVE_MOVE_BASE_NEIGHBORS ? NATIVE_MOVE_MAX_REFERENCES : NATIVE_MOVE_BASE_REFERENCES;
      return [coverage.outgoing, coverage.unresolved, coverage.backlinks].some((part) => (part.total ?? 0) > most) ? "move_reference_limit" as const : undefined;
    } catch (error) {
      // The Bridge says so of a Canvas over 5 MB. Any other failure says nothing of the file: the move itself will tell.
      return isCanvasPath(path) && reasonOf(error) === "read_failed" ? "citing_file_unsupported" as const : undefined;
    }
  }
  readCanvas(path: string) {
    return this.rest.readAtomicWriteCanvas({ contractVersion: 1, path },
      requestContextService.createRequestContext({ operation: "NativeNoteMoveCanvasRead" }));
  }
  apply(request: NativeMoveApply): Promise<unknown> {
    return this.rest.nativeNoteMoveApply(request,
      requestContextService.createRequestContext({ operation: "NativeNoteMoveApply" }));
  }
  status(operationId: string, preconditionDigest: string): Promise<unknown> {
    return this.rest.nativeNoteMoveStatus({ contractVersion: 1, operationId, preconditionDigest },
      requestContextService.createRequestContext({ operation: "NativeNoteMoveStatus" }));
  }
}
