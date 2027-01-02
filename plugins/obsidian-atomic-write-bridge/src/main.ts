import { inspectInstructionsRoot, instructionsRootProof } from "../../../src/services/vaultInstructionsRoot.js";
import { REVIEW_WRITE_REQUEST_COMMAND, writeRequestFile } from "../../../src/setup/writeRequest.js";
import type { LocalRestApiPublicApi } from "obsidian-local-rest-api";
import { fileBeingEdited, finishEditorSaves, showWrittenContent } from "../../shared/openEditors";
import { describeRestRoutes } from "../../shared/restOpenApi";
import { settingsText } from "../../shared/settingsLanguage";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  parseLinktext,
  parseYaml,
  stringifyYaml,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  getLanguage,
  resolveSubpath,
  Setting,
  TFile,
} from "obsidian";
import {
  ATOMIC_WRITE_CONTRACT_VERSION,
  ATOMIC_WRITE_REST_PREFIX,
  assertCanvasContentSize,
  assertBindingFingerprint,
  BindingConflictError,
  compareAndReplace,
  HashConflictError,
  parseCasRequest,
  parseCanvasCasRequest,
  parseCanvasReadRequest,
  parseNoteInspectRequest,
  parseNoteLinksRequest,
  parseResolveLinksRequest,
  parseReadRequest,
  parseDatePreparationRequest,
  sha256,
} from "./contract.js";
import { getFrontmatterDateIntegrationContract } from "./modifiedTimeIntegrations.js";
import { dateManagementScope, createTemplateDateGuard } from "./dateManagementScope.js";
import { createDatePreparation, DatePreparationArriving, DatePreparationDeferred, DatePreparationUnchanged, DatePreparationError, FILE_STAT_PROVENANCE_CONTRACT_VERSION } from "./datePreparation.js";
import { readNoteUtf8 } from "./readNoteUtf8.js";
import { createFdmCompletion } from './fdmCompletion.js';
import { projectNoteLinks } from "./noteLinks.js";
import { createNoteInspector, NOTE_INSPECT_CONTRACT_VERSION } from "./noteInspect.js";
import { createNoteCreateRoutes } from "./noteCreateRoutes.js";
import { createVaultFileCreateRoutes } from "./vaultFileCreateRoutes.js";
import { createNativeNoteMoveRoutes } from "./nativeNoteMoveRoutes.js";
import { createNoteDeleteRoutes } from "./noteDeleteRoutes.js";
import { createWriteRequestWindow } from "./writeRequestWindow.js";
import { inspectFrontmatterFormat, InvalidFrontmatter } from "./frontmatterFormat.js";
import { parseTaskToggleRequest, TASK_TOGGLE_CONTRACT_VERSION, toggleTaskLine } from "./taskToggle.js";
import {
  EFFECT_FENCE_CONTRACT_VERSION,
  EFFECT_FENCE_MAX_ATTEMPTS_PER_REQUEST,
  EffectFence,
  EffectFenceRefused,
} from "./effectFence.js";
import {
  RestExtensionLifecycle,
  RestExtensionPartialMountError,
} from "../../shared/restExtensionLifecycle.js";

type PluginData = {
  instanceId: string;
  allowWrites: boolean;
  allowCanvasWrites: boolean;
  allowNativeMoves: boolean;
  allowNoteCreates: boolean;
  allowBaseCreates?: boolean;
  allowCanvasCreates?: boolean;
  /** Absent in older data.json files; never written until the owner changes it. */
  requireEffectFence?: boolean;
  allowNoteDeletes: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function parseEffectFenceResolveRequest(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_request");
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body).sort().join("\0");
  if (keys !== ["attempts", "bindingFingerprint", "contractVersion", "includeLegacy", "mode"].join("\0") ||
      body.contractVersion !== EFFECT_FENCE_CONTRACT_VERSION || (body.mode !== "inspect" && body.mode !== "revoke") ||
      typeof body.includeLegacy !== "boolean" || typeof body.bindingFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/u.test(body.bindingFingerprint) || !Array.isArray(body.attempts) ||
      body.attempts.length > EFFECT_FENCE_MAX_ATTEMPTS_PER_REQUEST) throw new Error("invalid_request");
  const attempts = body.attempts.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid_request");
    const attempt = item as Record<string, unknown>;
    if (Object.keys(attempt).sort().join("\0") !== "attemptId\0epoch" || typeof attempt.epoch !== "string" ||
        typeof attempt.attemptId !== "string" || !UUID.test(attempt.epoch) || !UUID.test(attempt.attemptId)) throw new Error("invalid_request");
    return { epoch: attempt.epoch, attemptId: attempt.attemptId };
  });
  return { mode: body.mode, includeLegacy: body.includeLegacy, bindingFingerprint: body.bindingFingerprint, attempts };
}

type AtomicResource = "note" | "canvas";

function isObjectLike(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) ||
    typeof value === "function"
  );
}

/**
 * Error values cross the Local REST boundary. They can be proxies supplied by
 * integrations, so even ordinary inspection must not be allowed to throw.
 */
function safeInstanceOf(value: unknown, constructor: Function): boolean {
  try {
    return value instanceof constructor;
  } catch {
    return false;
  }
}

function safeProperty(value: unknown, property: string): unknown {
  if (!isObjectLike(value)) return undefined;
  try {
    return Reflect.get(value, property);
  } catch {
    return undefined;
  }
}

function safeMessageEquals(value: unknown, expected: string): boolean {
  return safeProperty(value, "message") === expected;
}

function responseStatus(res: any, status: number): any {
  if (typeof res?.status === "function") return res.status(status);
  if (res && "statusCode" in res) res.statusCode = status;
  return res;
}

function sendJson(res: any, status: number, payload: unknown): void {
  const target = responseStatus(res, status);
  if (typeof target?.json !== "function") {
    throw new Error("Local REST API response does not expose json().");
  }
  target.json(payload);
}

type AtomicPublicErrorDescriptor = {
  code: string;
  reasonCode: string;
  status: "blocked" | "conflict" | "not_found" | "rejected";
  retryable: boolean;
  message: string;
};

const ATOMIC_PUBLIC_ERRORS: Record<string, AtomicPublicErrorDescriptor> = {
  invalid_frontmatter: {
    code: "invalid_frontmatter",
    reasonCode: "invalid_frontmatter",
    status: "rejected",
    retryable: false,
    message: "The frontmatter must be a valid YAML mapping without duplicate keys.",
  },
  invalid_request: {
    code: "invalid_request",
    reasonCode: "request_rejected",
    status: "rejected",
    retryable: false,
    message: "The request could not be validated.",
  },
  note_not_found: {
    code: "note_not_found",
    reasonCode: "resource_not_found",
    status: "not_found",
    retryable: false,
    message: "The requested note was not found.",
  },
  canvas_not_found: {
    code: "canvas_not_found",
    reasonCode: "resource_not_found",
    status: "not_found",
    retryable: false,
    message: "The requested Canvas was not found.",
  },
  writes_disabled: {
    code: "writes_disabled",
    reasonCode: "write_not_authorized",
    status: "blocked",
    retryable: false,
    message: "Atomic note writes are disabled.",
  },
  canvas_writes_disabled: {
    code: "canvas_writes_disabled",
    reasonCode: "write_not_authorized",
    status: "blocked",
    retryable: false,
    message: "Atomic Canvas writes are disabled.",
  },
  binding_conflict: {
    code: "binding_conflict",
    reasonCode: "backend_binding_changed",
    status: "conflict",
    retryable: false,
    message:
      "The sealed backend binding no longer matches. Refresh status before retrying.",
  },
  hash_conflict: {
    code: "hash_conflict",
    reasonCode: "resource_changed",
    status: "conflict",
    retryable: false,
    message:
      "The resource changed after it was read. Read it again before retrying.",
  },
  atomic_write_creation_property_missing: {
    code: "atomic_write_creation_property_missing", reasonCode: "atomic_write_creation_property_missing",
    status: "blocked", retryable: false, message: "Date preparation requires vault owner intervention.",
  },
  date_preparation_failed: {
    code: "date_preparation_failed", reasonCode: "date_preparation_failed",
    status: "rejected", retryable: false, message: "Date preparation failed.",
  },
  date_preparation_fdm_pending: {
    code: "date_preparation_fdm_pending", reasonCode: "date_preparation_fdm_pending", status: "conflict", retryable: false,
    message: "The date manager still has pending work for this note; nothing was prepared. Plan again shortly.",
  },
  date_preparation_sync_arriving: {
    code: "date_preparation_sync_arriving", reasonCode: "date_preparation_sync_arriving", status: "conflict", retryable: true,
    message: "Obsidian Sync just brought this note and the date manager leaves it alone for now; nothing was prepared. Plan again from retryAt.",
  },
  // Internal: tells the server that it can release the lock of this attempt.
  date_preparation_unchanged: {
    code: "date_preparation_unchanged", reasonCode: "date_preparation_unchanged", status: "blocked", retryable: false,
    message: "The date manager did not date this note; its content is unchanged and nothing is pending.",
  },
  effect_fence_refused: {
    code: "effect_fence_refused", reasonCode: "effect_fence_refused", status: "blocked", retryable: false,
    message: "The write attempt was revoked, replayed or superseded; it produced no effect.",
  },
  read_error: {
    code: "read_error",
    reasonCode: "read_failed",
    status: "rejected",
    retryable: false,
    message: "The resource could not be read.",
  },
  write_error: {
    code: "write_error",
    reasonCode: "write_failed",
    status: "rejected",
    retryable: false,
    message: "The resource could not be written.",
  },
};

function safeErrorDetails(
  details: unknown,
): { actualSha256: string } | { retryAt: string } | undefined {
  if (!isObjectLike(details)) {
    return undefined;
  }
  try {
    if (Array.isArray(details)) return undefined;
  } catch {
    return undefined;
  }
  const retryAt = safeProperty(details, "retryAt");
  if (typeof retryAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(retryAt)) return { retryAt };
  const actualSha256 = safeProperty(details, "actualSha256");
  return typeof actualSha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(actualSha256)
    ? { actualSha256 }
    : undefined;
}

function safeHashConflictDetails(
  error: unknown,
): { actualSha256: string } | undefined {
  if (!safeInstanceOf(error, HashConflictError)) return undefined;
  const actualSha256 = safeProperty(error, "actualSha256");
  return typeof actualSha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(actualSha256)
    ? { actualSha256 }
    : undefined;
}

export function publicAtomicErrorPayload(
  code: unknown,
  _message?: unknown,
  details?: unknown,
) {
  const descriptor =
    typeof code === "string"
      ? (ATOMIC_PUBLIC_ERRORS[code] ?? ATOMIC_PUBLIC_ERRORS.invalid_request)
      : ATOMIC_PUBLIC_ERRORS.invalid_request;
  const safeDetails = safeErrorDetails(details);
  return {
    ok: false,
    contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
    status: descriptor.status,
    retryable: descriptor.retryable,
    error: {
      code: descriptor.code,
      reasonCode: descriptor.reasonCode,
      message: descriptor.message,
      ...(safeDetails ? { details: safeDetails } : {}),
    },
  };
}

const errorPayload = publicAtomicErrorPayload;

export default class OptimikeAtomicWriteBridgePlugin extends Plugin {
  private instanceId = "";
  private bindingFingerprint = "";
  private readonly missingResources = new WeakMap<object, AtomicResource>();
  private restLifecycle: RestExtensionLifecycle<object> | null = null;
  allowWrites = false;
  allowCanvasWrites = false;
  allowNativeMoves = false;
  allowNoteCreates = false;
  allowBaseCreates = false;
  allowCanvasCreates = false;
  requireEffectFence = false;
  effectFence!: EffectFence;
  allowNoteDeletes = false;
  private noteCreate: ReturnType<typeof createNoteCreateRoutes>;
  private baseCreate: ReturnType<typeof createVaultFileCreateRoutes>;
  private canvasCreate: ReturnType<typeof createVaultFileCreateRoutes>;
  private nativeMove: ReturnType<typeof createNativeNoteMoveRoutes>;
  private noteDelete: ReturnType<typeof createNoteDeleteRoutes>;
  private templateDateGuard!: ReturnType<typeof createTemplateDateGuard>;
  private datePreparation!: ReturnType<typeof createDatePreparation>;
  private fdmCompletion!: ReturnType<typeof createFdmCompletion>;
  private noteInspector!: ReturnType<typeof createNoteInspector>;

  async onload(): Promise<void> {
    const stored = (await this.loadData()) as Partial<PluginData> | null;
    this.instanceId =
      typeof stored?.instanceId === "string" && stored.instanceId.length > 0
        ? stored.instanceId
        : randomUUID();
    this.allowWrites = stored?.allowWrites === true;
    this.allowCanvasWrites = stored?.allowCanvasWrites === true;
    this.allowNativeMoves = stored?.allowNativeMoves === true;
    this.allowNoteCreates = stored?.allowNoteCreates === true;
    this.allowBaseCreates = stored?.allowBaseCreates === true;
    this.allowCanvasCreates = stored?.allowCanvasCreates === true;
    this.requireEffectFence = stored?.requireEffectFence === true;
    // Created before any route: every effect of this instance passes this fence.
    this.effectFence = new EffectFence({ requireFence: () => this.requireEffectFence });
    this.register(() => this.effectFence.dispose());
    this.allowNoteDeletes = stored?.allowNoteDeletes === true;
    const deviceStorageKey = "optimike-atomic-write-bridge:device-id";
    let deviceId = window.localStorage.getItem(deviceStorageKey);
    if (!deviceId) {
      deviceId = randomUUID();
      window.localStorage.setItem(deviceStorageKey, deviceId);
    }
    const adapter = this.app.vault.adapter as { getBasePath?: () => string };
    const basePath = adapter.getBasePath?.();
    if (!basePath) {
      throw new Error(
        "Atomic Write Bridge requires a desktop filesystem vault identity.",
      );
    }
    this.bindingFingerprint = createHash("sha256")
      .update(`${deviceId}\0${this.instanceId}\0${basePath}`, "utf8")
      .digest("hex");
    if (
      stored?.instanceId !== this.instanceId ||
      stored?.allowWrites !== this.allowWrites ||
      stored?.allowCanvasWrites !== this.allowCanvasWrites ||
      stored?.allowNativeMoves !== this.allowNativeMoves ||
      stored?.allowNoteCreates !== this.allowNoteCreates ||
      (stored?.allowBaseCreates !== undefined && stored.allowBaseCreates !== this.allowBaseCreates) ||
      (stored?.allowCanvasCreates !== undefined && stored.allowCanvasCreates !== this.allowCanvasCreates) ||
      (stored?.allowNoteDeletes !== undefined && stored.allowNoteDeletes !== this.allowNoteDeletes)
    ) {
      await this.saveSettings();
    }
    try {
      this.nativeMove = createNativeNoteMoveRoutes(this.app, {
        binding: () => this.bindingFingerprint,
        enabled: () => this.allowNativeMoves,
        registerEvent: (event) => this.registerEvent(event),
        enterEffect: (fence) => this.effectFence.enter(fence),
      });
    } catch {
      // An unsupported native host must not disable the existing atomic CAS routes.
      this.nativeMove = undefined;
    }
    try {
      this.noteDelete = createNoteDeleteRoutes(this.app, {
        binding: () => this.bindingFingerprint,
        enabled: () => this.allowNoteDeletes,
        registerEvent: (event) => this.registerEvent(event),
        enterEffect: (fence) => this.effectFence.enter(fence),
      });
    } catch {
      // An unsupported host must not disable the existing atomic CAS routes.
      this.noteDelete = undefined;
    }
    try {
      this.noteCreate = createNoteCreateRoutes(this.app, {
        binding: () => this.bindingFingerprint, enabled: () => this.allowNoteCreates,
        enterEffect: (fence) => this.effectFence.enter(fence),
      });
    } catch { this.noteCreate = undefined; }
    for (const kind of ["base", "canvas"] as const) {
      let routes: ReturnType<typeof createVaultFileCreateRoutes>;
      try {
        routes = createVaultFileCreateRoutes(this.app, {
          kind, parseYaml, binding: () => this.bindingFingerprint,
          enabled: () => kind === "base" ? this.allowBaseCreates : this.allowCanvasCreates,
          enterEffect: (fence) => this.effectFence.enter(fence),
        });
      } catch { routes = undefined; }
      if (kind === "base") this.baseCreate = routes; else this.canvasCreate = routes;
    }
    this.addSettingTab(new AtomicWriteSettingsTab(this.app, this));
    this.templateDateGuard = createTemplateDateGuard(this.app);
    this.register(() => this.templateDateGuard.dispose());
    this.datePreparation = createDatePreparation(this.app, parseYaml, {
      enabled: () => this.allowWrites,
      enterEffect: (fence) => this.effectFence.enter(fence),
    });
    this.register(() => this.datePreparation.dispose());
    this.fdmCompletion = createFdmCompletion(this.app);
    this.register(() => this.fdmCompletion.dispose());
    this.noteInspector = createNoteInspector({
      app: this.app as any,
      styleSheets: () => activeDocument.styleSheets as any,
      isFile: (value): value is TFile => safeInstanceOf(value, TFile),
      parseLinktext,
      parseYaml,
      resolveSubpath: (cache, subpath) => resolveSubpath(cache as any, subpath),
    });
    // Themes and snippets define callout types; rebuild the catalog when CSS changes.
    this.registerEvent(this.app.workspace.on("css-change", () => this.noteInspector.invalidateCallouts()));
    this.watchWriteRequests(basePath);
    void this.registerRestExtension();
  }

  /** The installer never turns writing on: it leaves a request, and the person answers here. */
  private watchWriteRequests(basePath: string): void {
    const directory = join(basePath, this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
    const requests = createWriteRequestWindow({
      get file() { return join(directory, writeRequestFile(basePath)); },
      vault: basePath,
      allowed: () => this.allowWrites && this.allowNoteCreates,
      movesOpen: () => this.allowNativeMoves,
      allow: async () => {
        const before = [this.allowWrites, this.allowNoteCreates] as const;
        this.allowWrites = this.allowNoteCreates = true;
        try {
          await this.saveSettings();
        } catch (error) {
          [this.allowWrites, this.allowNoteCreates] = before;
          throw error;
        }
      },
      window: () => new Modal(this.app),
      notice: (message) => void new Notice(message, 10_000),
      text: settingsText(getLanguage),
    });
    this.register(() => requests.dispose());
    this.addCommand({
      id: REVIEW_WRITE_REQUEST_COMMAND,
      name: settingsText(getLanguage)("Answer a pending write request", "Répondre à une demande d’écriture en attente"),
      checkCallback: (checking) => {
        const pending = requests.pending();
        if (pending && !checking) requests.review();
        return pending;
      },
    });
    this.app.workspace.onLayoutReady(() => requests.review());
  }

  async saveSettings(): Promise<void> {
    await this.saveData({
      instanceId: this.instanceId,
      allowWrites: this.allowWrites,
      allowCanvasWrites: this.allowCanvasWrites,
      allowNativeMoves: this.allowNativeMoves,
      allowNoteCreates: this.allowNoteCreates,
      allowBaseCreates: this.allowBaseCreates,
      allowCanvasCreates: this.allowCanvasCreates,
      requireEffectFence: this.requireEffectFence,
      allowNoteDeletes: this.allowNoteDeletes,
    } satisfies PluginData);
  }

  private file(path: string, resource: AtomicResource = "note"): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!safeInstanceOf(file, TFile)) {
      const missing = new Error();
      this.missingResources.set(missing, resource);
      throw missing;
    }
    return file as TFile;
  }

  private missingResource(error: unknown): AtomicResource | undefined {
    if (!isObjectLike(error)) return undefined;
    try {
      return this.missingResources.get(error);
    } catch {
      return undefined;
    }
  }

  private isMissingResource(
    error: unknown,
    resource: AtomicResource,
  ): boolean {
    return (
      this.missingResource(error) === resource ||
      safeMessageEquals(
        error,
        `${resource === "canvas" ? "Canvas" : "Note"} not found.`,
      )
    );
  }

  private async registerRestExtension(): Promise<void> {
    this.fdmCompletion ??= createFdmCompletion(this.app);
    this.effectFence ??= new EffectFence({ requireFence: () => this.requireEffectFence });
    await new Promise<void>((resolve) =>
      this.app.workspace.onLayoutReady(() => resolve()),
    );
    this.restLifecycle = new RestExtensionLifecycle({
      probe: () =>
        (this.app as any).plugins?.plugins?.["obsidian-local-rest-api"] ??
        (this.app as any).plugins?.getPlugin?.("obsidian-local-rest-api") ??
        null,
      mount: (restPlugin: any) => {
      const getPublicApi =
        typeof restPlugin?.getPublicApi === "function"
          ? restPlugin.getPublicApi.bind(restPlugin)
          : undefined;
      if (!getPublicApi) return null;
      const nativeApi: LocalRestApiPublicApi | undefined = getPublicApi(this.manifest);
      if (!nativeApi || typeof nativeApi.addRoute !== "function") return null;
      const documentation = describeRestRoutes(nativeApi, this.manifest.id);
      const api = documentation.api;
      if (!api || typeof api.addRoute !== "function") return null;
      const instructionLeases = new Set<import("node:http").ServerResponse>();
      const unmount = () => {
        for (const response of instructionLeases) response.destroy();
        instructionLeases.clear();
        api.unregister?.();
      };

      try {
      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/status`)
        .get(async (req: any, res: any) => {
          const challenge = req.headers?.["x-optimike-instructions-challenge"];
          if (typeof challenge === "string" && UUID.test(challenge)) {
            try {
              const adapter = this.app.vault.adapter as { getBasePath?: () => string };
              if (instructionLeases.size >= 8 || !adapter.getBasePath) return sendJson(res, 503, { ok: false });
              instructionLeases.add(res);
              res.once("close", () => instructionLeases.delete(res));
              const { path: root, stat } = await inspectInstructionsRoot(adapter.getBasePath());
              if (res.destroyed) return;
              const proof = instructionsRootProof(challenge, root, stat,
                req.socket.remotePort, req.socket.localPort);
              // An open, bodyless stream binds the proof to this mounted vault.
              // Unmounting the Bridge or restarting Desktop revokes every lease.
              res.setHeader("X-Optimike-Instructions-Proof", proof);
              res.setHeader("Cache-Control", "no-store");
              res.setTimeout(0);
              res.flushHeaders();
              return;
            } catch {
              instructionLeases.delete(res);
              if (!res.destroyed) return sendJson(res, 503, { ok: false });
              return;
            }
          }
          const dateContract = getFrontmatterDateIntegrationContract(this.app);
          sendJson(res, 200, {
            ok: true,
            contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
            plugin: {
              id: this.manifest.id,
              version: this.manifest.version,
            },
            lifecycle: this.restLifecycle?.snapshot() ?? null,
            backend: {
              kind: "obsidian-vault-process",
              bindingFingerprint: this.bindingFingerprint,
              atomicCas: true,
              writeEnabled: this.allowWrites,
              canvasAtomicCas: true,
              canvasWriteEnabled: this.allowCanvasWrites,
            },
            datePreparation: { contractVersion: 1, supported: true, fileStatProvenance: { contractVersion: FILE_STAT_PROVENANCE_CONTRACT_VERSION } },
            effectFence: this.effectFence.capability(),
            frontmatterFormat: { contractVersion: 1, supported: typeof (this.app as any).metadataTypeManager?.getAssignedWidget === "function" },
            noteLinks: { resolve: true },
            noteInspect: { contractVersion: NOTE_INSPECT_CONTRACT_VERSION, supported: true },
            taskToggle: { contractVersion: TASK_TOGGLE_CONTRACT_VERSION, supported: true },
            nativeMove: this.nativeMove?.capabilities() ?? { supported: false, enabled: false },
            noteCreate: this.noteCreate?.capabilities() ?? { supported: false, enabled: false },
            baseCreate: this.baseCreate?.capabilities() ?? { supported: false, enabled: false },
            canvasCreate: this.canvasCreate?.capabilities() ?? { supported: false, enabled: false },
            noteDelete: this.noteDelete?.capabilities() ?? { supported: false, enabled: false },
            limits: { markdownOnly: true },
            settlement: {
              contractVersion: 1,
              completion: this.fdmCompletion.capability(),
              modifiedTimeFrontmatter: {
                integrations: dateContract.settlementIntegrations,
                utcOffsetMinutes: -new Date().getTimezoneOffset(),
              },
            },
            protection: {
              contractVersion: 1,
              frontmatterDateProperties: {
                integrations: dateContract.protectionIntegrations,
                unsupportedIntegrations: dateContract.unsupportedIntegrations,
              },
            },
          });
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/effect-fence/resolve`)
        .post((req: any, res: any) => {
          let request: ReturnType<typeof parseEffectFenceResolveRequest>;
          try {
            request = parseEffectFenceResolveRequest(req?.body);
          } catch {
            sendJson(res, 400, errorPayload("invalid_request"));
            return;
          }
          try {
            assertBindingFingerprint(request.bindingFingerprint, this.bindingFingerprint);
            // Synchronous on purpose: no effect route can interleave between verdicts.
            const results = request.attempts.map((attempt) => ({
              ...attempt,
              ...this.effectFence.resolve(attempt, request.mode as "inspect" | "revoke"),
            }));
            sendJson(res, 200, {
              ok: true,
              contractVersion: EFFECT_FENCE_CONTRACT_VERSION,
              bindingFingerprint: this.bindingFingerprint,
              epoch: this.effectFence.epoch,
              mode: request.mode,
              results,
              ...(request.includeLegacy ? { legacy: this.effectFence.legacy() } : {}),
            });
          } catch (error) {
            sendJson(res, safeInstanceOf(error, BindingConflictError) ? 409 : 500,
              errorPayload(safeInstanceOf(error, BindingConflictError) ? "binding_conflict" : "read_error"));
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/frontmatter/format`)
        .post((req: any, res: any) => {
          try {
            const body = req?.body;
            if (!body || body.contractVersion !== 1 || typeof body.yaml !== "string" ||
                Buffer.byteLength(body.yaml, "utf8") > 5 * 1024 * 1024 ||
                Object.keys(body).some((key) => key !== "contractVersion" && key !== "yaml")) {
              sendJson(res, 400, errorPayload("invalid_request"));
              return;
            }
            const types = (this.app as any).metadataTypeManager;
            if (typeof types?.getAssignedWidget !== "function") {
              sendJson(res, 503, errorPayload("read_error"));
              return;
            }
            const result = inspectFrontmatterFormat(body.yaml, parseYaml, stringifyYaml, types);
            sendJson(res, 200, { ok: true, contractVersion: 1, bindingFingerprint: this.bindingFingerprint, ...result });
          } catch (error) {
            // Parser diagnostics can contain private frontmatter; never return them.
            const invalid = safeInstanceOf(error, InvalidFrontmatter);
            sendJson(res, invalid ? 400 : 503, errorPayload(invalid ? "invalid_frontmatter" : "read_error"));
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/tasks/toggle-preview`)
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseTaskToggleRequest>;
          try {
            request = parseTaskToggleRequest(req?.body);
          } catch {
            sendJson(res, 400, errorPayload("invalid_request"));
            return;
          }
          try {
            assertBindingFingerprint(request.bindingFingerprint, this.bindingFingerprint);
            // Computes the lines only. The caller seals them in a plan, applied by /notes/cas.
            sendJson(res, 200, {
              ok: true,
              contractVersion: TASK_TOGGLE_CONTRACT_VERSION,
              bindingFingerprint: this.bindingFingerprint,
              ...await toggleTaskLine(this.app, request),
            });
          } catch (error) {
            const conflict = safeInstanceOf(error, BindingConflictError);
            sendJson(res, conflict ? 409 : 500, errorPayload(conflict ? "binding_conflict" : "read_error"));
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/canvas/read`)
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseCanvasReadRequest>;
          try {
            request = parseCanvasReadRequest(req?.body);
          } catch (error) {
            sendJson(
              res,
              400,
              errorPayload("invalid_request"),
            );
            return;
          }
          try {
            const content = await this.app.vault.read(
              this.file(request.path, "canvas"),
            );
            assertCanvasContentSize(content);
            sendJson(res, 200, {
              ok: true,
              contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
              path: request.path,
              content,
              sha256: sha256(content),
              size: Buffer.byteLength(content, "utf8"),
              bindingFingerprint: this.bindingFingerprint,
            });
          } catch (error) {
            const notFound = this.isMissingResource(error, "canvas");
            sendJson(
              res,
              notFound ? 404 : 500,
              errorPayload(notFound ? "canvas_not_found" : "read_error"),
            );
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/canvas/cas`)
        .post(async (req: any, res: any) => {
          try {
            if (!this.allowCanvasWrites) {
              sendJson(
                res,
                403,
                errorPayload(
                  "canvas_writes_disabled",
                  "Atomic Canvas writes are disabled in the bridge settings.",
                ),
              );
              return;
            }
            let request: ReturnType<typeof parseCanvasCasRequest>;
            try {
              request = parseCanvasCasRequest(req?.body);
            } catch (error) {
              sendJson(
                res,
                400,
                errorPayload("invalid_request"),
              );
              return;
            }
            assertBindingFingerprint(
              request.bindingFingerprint,
              this.bindingFingerprint,
            );
            let beforeSha256 = "";
            let settleEffect: (() => void) | undefined;
            let written: string;
            let hideWrite: (() => void) | undefined;
            await finishEditorSaves(this.app, [request.path]);
            try {
              written = await this.app.vault.process(
                this.file(request.path, "canvas"),
                (current) => {
                  const result = compareAndReplace(
                    current,
                    request.expectedSha256,
                    request.nextContent,
                  );
                  if (fileBeingEdited(this.app, [request.path])) throw new HashConflictError(result.beforeSha256);
                  // Effect point: the fence and the CAS decide in the same synchronous callback.
                  settleEffect = this.effectFence.enter(request.fence);
                  hideWrite = showWrittenContent(this.app, request.path, current, result.content);
                  beforeSha256 = result.beforeSha256;
                  return result.content;
                },
              );
            } catch (error) {
              hideWrite?.();
              throw error;
            } finally {
              settleEffect?.();
            }
            sendJson(res, 200, {
              ok: true,
              contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
              path: request.path,
              beforeSha256,
              afterSha256: sha256(written),
              size: Buffer.byteLength(written, "utf8"),
              bindingFingerprint: this.bindingFingerprint,
            });
          } catch (error) {
            if (safeInstanceOf(error, BindingConflictError)) {
              sendJson(
                res,
                409,
                errorPayload("binding_conflict"),
              );
              return;
            }
            if (safeInstanceOf(error, EffectFenceRefused)) {
              sendJson(res, 403, errorPayload("effect_fence_refused"));
              return;
            }
            if (safeInstanceOf(error, HashConflictError)) {
              sendJson(
                res,
                409,
                errorPayload(
                  "hash_conflict",
                  undefined,
                  safeHashConflictDetails(error),
                ),
              );
              return;
            }
            const notFound = this.isMissingResource(error, "canvas");
            sendJson(
              res,
              notFound ? 404 : 500,
              errorPayload(notFound ? "canvas_not_found" : "write_error"),
            );
          }
        });

      api
        .addRoute(ATOMIC_WRITE_REST_PREFIX + "/notes/links/resolve")
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseResolveLinksRequest>;
          try {
            request = parseResolveLinksRequest(req?.body);
          } catch {
            sendJson(res, 400, errorPayload("invalid_request"));
            return;
          }
          sendJson(res, 200, {
            ok: true,
            contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
            path: request.path,
            targets: request.links.map(
              (link) => this.app.metadataCache.getFirstLinkpathDest(link, request.path)?.path ?? null,
            ),
          });
        });

      api
        .addRoute(ATOMIC_WRITE_REST_PREFIX + "/notes/links")
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseNoteLinksRequest>;
          try {
            request = parseNoteLinksRequest(req?.body);
          } catch {
            sendJson(res, 400, errorPayload("invalid_request"));
            return;
          }
          try {
            const file = this.file(request.path);
            const metadataCache = this.app.metadataCache;
            const cache = metadataCache.getFileCache(file);
            const projection = projectNoteLinks({
              sourcePath: file.path,
              cacheAvailable: cache !== null,
              links: cache?.links ?? [],
              embeds: cache?.embeds ?? [],
              frontmatterLinks: cache?.frontmatterLinks ?? [],
              resolvedLinks: metadataCache.resolvedLinks,
              unresolvedLinks: metadataCache.unresolvedLinks,
              limit: request.limit,
              parseLinktext,
              resolveLink: (linkPath, sourcePath) =>
                metadataCache.getFirstLinkpathDest(linkPath, sourcePath)?.path ?? null,
              validateSubpath: (targetPath, subpath) => {
                const target = this.app.vault.getAbstractFileByPath(targetPath);
                if (!safeInstanceOf(target, TFile)) {
                  return { status: "unknown", reason: "target_file_unavailable" };
                }
                const targetCache = metadataCache.getFileCache(target as TFile);
                if (!targetCache) {
                  return { status: "unknown", reason: "target_cache_unavailable" };
                }
                const resolved = resolveSubpath(targetCache, subpath);
                if (!resolved) return { status: "invalid" };
                return { status: "valid", type: resolved.type };
              },
            });
            sendJson(res, 200, {
              ok: true,
              contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
              path: file.path,
              backend: {
                kind: "obsidian-metadata-cache",
                bindingFingerprint: this.bindingFingerprint,
              },
              cache: {
                available: cache !== null,
                consistency: "best_effort_non_atomic_snapshot",
                freshness: {
                  status: cache === null ? "unavailable" : "unknown",
                  observedAt: new Date().toISOString(),
                  observedFileMtimeMs: file.stat.mtime,
                  reason:
                    cache === null
                      ? "source_metadata_cache_unavailable"
                      : "public_metadata_cache_exposes_no_cache_timestamp",
                },
              },
              provenance: {
                sourceMetadata: "metadataCache.getFileCache",
                resolution: "metadataCache.getFirstLinkpathDest",
                subpath: "resolveSubpath",
                backlinks: "metadataCache.resolvedLinks",
                unresolved: "metadataCache.unresolvedLinks",
              },
              ...projection,
            });
          } catch (error) {
            const notFound = this.isMissingResource(error, "note");
            sendJson(
              res,
              notFound ? 404 : 500,
              errorPayload(notFound ? "note_not_found" : "read_error"),
            );
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/notes/inspect`)
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseNoteInspectRequest>;
          try {
            request = parseNoteInspectRequest(req?.body);
          } catch {
            sendJson(res, 400, errorPayload("invalid_request"));
            return;
          }
          try {
            const result = await this.noteInspector.inspect(request);
            sendJson(res, 200, {
              ok: true,
              contractVersion: NOTE_INSPECT_CONTRACT_VERSION,
              path: request.path ?? null,
              bindingFingerprint: this.bindingFingerprint,
              ...result,
            });
          } catch {
            // Never project content or parser diagnostics from a failed inspection.
            sendJson(res, 500, errorPayload("read_error"));
          }
        });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/notes/read`)
        .post(async (req: any, res: any) => {
          let request: ReturnType<typeof parseReadRequest>;
          try {
            request = parseReadRequest(req?.body);
          } catch (error) {
            sendJson(
              res,
              400,
              errorPayload("invalid_request"),
            );
            return;
          }
          try {
            const read = () => readNoteUtf8(this.app.vault, this.file(request.path));
            const observed = request.completionToken
              ? await this.fdmCompletion.read(request.path, request.completionToken, read)
              : { content: await read() };
            const { content } = observed;
            this.templateDateGuard?.ensure();
            const dateManagement = await dateManagementScope(this.app, request.path);
            sendJson(res, 200, {
              ok: true,
              contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
              path: request.path,
              content,
              sha256: sha256(content),
              size: Buffer.byteLength(content, "utf8"),
              bindingFingerprint: this.bindingFingerprint,
              dateManagement,
              ...('completion' in observed ? { completion: observed.completion } : {}),
            });
          } catch (error) {
            const notFound = this.isMissingResource(error, "note");
            sendJson(
              res,
              notFound ? 404 : 500,
              errorPayload(notFound ? "note_not_found" : "read_error"),
            );
          }
        });

      api.addRoute(`${ATOMIC_WRITE_REST_PREFIX}/notes/prepare-date`).post(async (req: any, res: any) => {
        let request: ReturnType<typeof parseDatePreparationRequest>;
        try { request = parseDatePreparationRequest(req?.body); }
        catch { sendJson(res, 400, errorPayload("invalid_request")); return; }
        try {
          assertBindingFingerprint(request.bindingFingerprint, this.bindingFingerprint);
          this.templateDateGuard?.ensure();
          await finishEditorSaves(this.app, [request.path]);
          const prepared = await this.datePreparation(request);
          const content = prepared.content;
          sendJson(res, 200, { ok: true, contractVersion: 1, path: request.path, content,
            sha256: sha256(content), size: Buffer.byteLength(content, "utf8"), bindingFingerprint: this.bindingFingerprint,
            ...(prepared.datePreparation ? { datePreparation: prepared.datePreparation } : {}) });
        } catch (error) {
          if (safeInstanceOf(error, BindingConflictError)) sendJson(res, 409, errorPayload("binding_conflict"));
          else if (safeInstanceOf(error, EffectFenceRefused)) sendJson(res, 403, errorPayload("effect_fence_refused"));
          else if (safeInstanceOf(error, DatePreparationDeferred)) sendJson(res, 409, errorPayload("date_preparation_fdm_pending"));
          else if (error instanceof DatePreparationArriving) sendJson(res, 409, errorPayload("date_preparation_sync_arriving", undefined, { retryAt: new Date(error.retryAtMs).toISOString() }));
          else if (safeInstanceOf(error, HashConflictError)) sendJson(res, 409, errorPayload("hash_conflict", undefined, safeHashConflictDetails(error)));
          else if (safeInstanceOf(error, DatePreparationUnchanged)) sendJson(res, 422, errorPayload("date_preparation_unchanged"));
          else if (safeInstanceOf(error, DatePreparationError)) sendJson(res, 422, errorPayload("atomic_write_creation_property_missing"));
          else sendJson(res, 500, errorPayload("date_preparation_failed"));
        }
      });

      api
        .addRoute(`${ATOMIC_WRITE_REST_PREFIX}/notes/cas`)
        .post(async (req: any, res: any) => {
          try {
            if (!this.allowWrites) {
              sendJson(
                res,
                403,
                errorPayload(
                  "writes_disabled",
                  "Atomic note writes are disabled in the bridge settings.",
                ),
              );
              return;
            }
            let request: ReturnType<typeof parseCasRequest>;
            try {
              request = parseCasRequest(req?.body);
            } catch (error) {
              sendJson(
                res,
                400,
                errorPayload("invalid_request"),
              );
              return;
            }
            assertBindingFingerprint(
              request.bindingFingerprint,
              this.bindingFingerprint,
            );
            this.templateDateGuard?.ensure();
            let beforeSha256 = "";
            await finishEditorSaves(this.app, [request.path]);
            const completionToken = await this.fdmCompletion.beginForPath(request.path);
            let written: string;
            let settleEffect: (() => void) | undefined;
            try { written = await this.app.vault.process(
              this.file(request.path),
              (current) => {
                const result = compareAndReplace(
                  current,
                  request.expectedSha256,
                  request.nextContent,
                );
                if (fileBeingEdited(this.app, [request.path])) throw new HashConflictError(result.beforeSha256);
                // Effect point: a revocation handled before this callback refuses the
                // write; one handled after it observes effect_in_progress/settled.
                settleEffect = this.effectFence.enter(request.fence);
                beforeSha256 = result.beforeSha256;
                return result.content;
              },
            );
            } catch (error) { this.fdmCompletion.cancel(completionToken); throw error; }
            finally { settleEffect?.(); }
            this.fdmCompletion.activate(completionToken);
            sendJson(res, 200, {
              ...(completionToken ? { completionToken } : {}),
              ok: true,
              contractVersion: ATOMIC_WRITE_CONTRACT_VERSION,
              path: request.path,
              beforeSha256,
              afterSha256: sha256(written),
              size: Buffer.byteLength(written, "utf8"),
              bindingFingerprint: this.bindingFingerprint,
            });
          } catch (error) {
            if (safeInstanceOf(error, BindingConflictError)) {
              sendJson(
                res,
                409,
                errorPayload("binding_conflict"),
              );
              return;
            }
            if (safeInstanceOf(error, EffectFenceRefused)) {
              sendJson(res, 403, errorPayload("effect_fence_refused"));
              return;
            }
            if (safeInstanceOf(error, HashConflictError)) {
              sendJson(
                res,
                409,
                errorPayload(
                  "hash_conflict",
                  undefined,
                  safeHashConflictDetails(error),
                ),
              );
              return;
            }
            const notFound = this.isMissingResource(error, "note");
            sendJson(
              res,
              notFound ? 404 : 500,
              errorPayload(notFound ? "note_not_found" : "write_error"),
            );
          }
        });

      this.nativeMove?.mount(api);
      this.noteDelete?.mount(api);
      this.noteCreate?.mount(api);
      this.baseCreate?.mount(api);
      this.canvasCreate?.mount(api);
      console.info("[" + this.manifest.id + "] optional OpenAPI: " + documentation.publish());
      return unmount;
      } catch {
        const rollback = unmount;
        try {
          rollback();
        } catch {
          throw new RestExtensionPartialMountError(rollback);
        }
        throw new Error("Local REST API route registration failed.");
      }
      },
      onCleanupError: () =>
        console.warn(
          "[atomic-write-bridge] Local REST API extension cleanup failed.",
        ),
    });
    this.register(() => {
      this.restLifecycle?.stop();
      this.restLifecycle = null;
    });
    this.restLifecycle.start();
  }
}

class AtomicWriteSettingsTab extends PluginSettingTab {
  constructor(
    app: any,
    private readonly bridge: OptimikeAtomicWriteBridgePlugin,
  ) {
    super(app, bridge);
  }

  display(): void {
    const { containerEl } = this;
    const t = settingsText(getLanguage);
    containerEl.empty();
    containerEl.createEl("h3", { text: "Optimike Atomic Write Bridge" });
    new Setting(containerEl)
      .setName(t("Allow note creation", "Autoriser la création exclusive de notes"))
      .setDesc(t(
        "Off by default. Creates one Markdown note at the exact name requested, never overwriting a note or adding a suffix. Obsidian may index it a little later; an uncertain write is never blindly retried.",
        "Désactivé par défaut. Crée une note Markdown explicitement nommée, sans écrasement ni suffixe. Indexation Obsidian éventuelle ; aucune reprise aveugle d’une écriture incertaine.",
      ))
      .addToggle((toggle) => toggle.setValue(this.bridge.allowNoteCreates).onChange(async (value) => {
        this.bridge.allowNoteCreates = value;
        await this.bridge.saveSettings();
      }));
    new Setting(containerEl)
      .setName(t("Allow Base creation", "Autoriser la création exclusive de Bases"))
      .setDesc(t(
        "Off by default. Creates one validated .base file at the exact name requested, never overwriting a file or adding a suffix. Never changes an existing Base.",
        "Désactivé par défaut. Crée un fichier .base explicitement nommé et déjà validé, sans écrasement ni suffixe. Ne modifie jamais une Base existante.",
      ))
      .addToggle((toggle) => toggle.setValue(this.bridge.allowBaseCreates).onChange(async (value) => {
        this.bridge.allowBaseCreates = value;
        await this.bridge.saveSettings();
      }));
    new Setting(containerEl)
      .setName(t("Allow Canvas creation", "Autoriser la création exclusive de Canvas"))
      .setDesc(t(
        "Off by default. Creates one .canvas file with a validated graph at the exact name requested, never overwriting a file or adding a suffix. Never changes an existing Canvas.",
        "Désactivé par défaut. Crée un fichier .canvas explicitement nommé, au graphe validé, sans écrasement ni suffixe. Ne modifie jamais un Canvas existant.",
      ))
      .addToggle((toggle) => toggle.setValue(this.bridge.allowCanvasCreates).onChange(async (value) => {
        this.bridge.allowCanvasCreates = value;
        await this.bridge.saveSettings();
      }));
    new Setting(containerEl)
      .setName(t("Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"))
      .setDesc(t(
        "Off by default. One Markdown note at a time; the check after the move covers the links observed around the note, not the whole graph. The server also requires MCP_WRITE_MODE=full.",
        "Désactivé par défaut. Une note Markdown à la fois ; le postflight vérifie le voisinage observé, pas tout le graphe. Le serveur exige aussi MCP_WRITE_MODE=full.",
      ))
      .addToggle((toggle) => toggle.setValue(this.bridge.allowNativeMoves).onChange(async (value) => {
        this.bridge.allowNativeMoves = value;
        await this.bridge.saveSettings();
      }));
    new Setting(containerEl)
      .setName(t("Allow note deletion", "Autoriser les suppressions gouvernées de notes"))
      .setDesc(t(
        "Off by default. One Markdown note at a time, only to the trash chosen in Obsidian's “Deleted files” setting; permanent deletion is refused. The server also requires MCP_WRITE_MODE=full.",
        "Désactivé par défaut. Une note Markdown à la fois, uniquement vers la corbeille d’Obsidian selon le réglage « Fichiers supprimés » ; la suppression définitive est refusée. Le serveur exige aussi MCP_WRITE_MODE=full.",
      ))
      .addToggle((toggle) => toggle.setValue(this.bridge.allowNoteDeletes).onChange(async (value) => {
        this.bridge.allowNoteDeletes = value;
        await this.bridge.saveSettings();
      }));
    new Setting(containerEl)
      .setName(t("Allow note edits", "Autoriser les écritures atomiques"))
      .setDesc(
        t(
          "Off by default. Lets the server change existing Markdown notes through Local REST API. Each change is refused if the note no longer matches the exact SHA-256 that was read.",
          "Désactivé par défaut. Autorise uniquement les remplacements de notes Markdown avec précondition SHA-256 exacte via Local REST API.",
        ),
      )
      .addToggle((toggle) =>
        toggle.setValue(this.bridge.allowWrites).onChange(async (value) => {
          this.bridge.allowWrites = value;
          await this.bridge.saveSettings();
        }),
      );
    new Setting(containerEl)
      .setName(t("Require a fence token for every write", "Exiger un jeton de fence pour toute écriture"))
      .setDesc(
        t(
          "Off by default. Refuses any write without an attempt token (older MCP clients). Must stay on for at least 10 minutes in a row to close past operations that were sent without a token.",
          "Désactivé par défaut. Refuse toute écriture qui ne porte pas de jeton de tentative (clients MCP antérieurs). Nécessaire, pendant au moins 10 minutes continues, pour clore les opérations historiques envoyées sans jeton.",
        ),
      )
      .addToggle((toggle) =>
        toggle.setValue(this.bridge.requireEffectFence).onChange(async (value) => {
          this.bridge.requireEffectFence = value;
          this.bridge.effectFence.requireFenceChanged();
          await this.bridge.saveSettings();
        }),
      );
    new Setting(containerEl)
      .setName(t("Allow Canvas edits", "Autoriser les écritures Canvas atomiques"))
      .setDesc(
        t(
          "Off by default. Lets the server change existing Canvas files. Each change is refused if the graph is not valid or the file no longer matches the exact SHA-256 that was read.",
          "Désactivé par défaut. Autorise uniquement les mutations gouvernées de fichiers JSON Canvas avec précondition SHA-256 exacte et validation du graphe.",
        ),
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.bridge.allowCanvasWrites)
          .onChange(async (value) => {
            this.bridge.allowCanvasWrites = value;
            await this.bridge.saveSettings();
          }),
      );
  }
}
