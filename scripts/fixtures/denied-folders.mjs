// A throwaway vault with a secret folder, and a loopback "Obsidian" that never
// filters anything: every route answers with the secret notes when the real
// application would. What the MCP lets through is therefore the MCP's doing.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { nativeFormatFixture } from "./native-frontmatter-format.mjs";
import { compileBaseQueryFilter } from "../../dist/services/baseQueryFilter.js";
import { createPolicyDigest, noteCreateHash } from "../../dist/services/noteCreateContract.js";
import { inspectInstructionsRoot, instructionsRootProof } from "../../dist/services/vaultInstructionsRoot.js";
import { smartTextHash } from "../../dist/services/smartEnvV3.js";
import { parse } from "yaml";
import { createIndex, createNoteServices, normalizeTask, publicAtomicErrorPayload, queryTasks, walk } from "./denied-folders-bridges.mjs";

export const FOLDER = "Journal intime";
export const NESTED = "Clients/Santé";
/** Words that exist only inside a denied folder: in the text, a title, a property, a tag, a task, a Base, a Canvas. */
export const SECRETS = ["xylophonequartz", "zorglub", "krypte", "vermillonesque"];
const WORD = SECRETS[0];
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const BINDING = sha("denied-folders-fixture");
const CREATE_BINDING = sha("denied-folders-create");
const POLICY = { version: 1, utcOffsetMinutes: 0, fields: [] };

const FILES = {
  "AGENTS.md": "Règle du coffre.\n",
  "Notes/Ouverte.md": "---\nhumeur: calme\ntags: [public]\n---\nTexte ouvert commun.\n\n- [ ] tâche ouverte 📅 2099-01-01\n- [ ] ouverte {{operonId:: open001}} {{status:: Project.Planned}}\n",
  "Notes/Voisine.md": "---\nhumeur: calme\n---\nVoir [[Ouverte]] commun.\n",
  "Notes/Tableau.base": "filters:\n  and:\n    - file.ext == \"md\"\nformulas:\n  un: \"1\"\nproperties:\n  note.humeur:\n    displayName: Humeur\nviews:\n  - type: table\n    name: Table\n    order: [file.name, humeur]\n",
  "Notes/Carte.canvas": "{\"nodes\":[{\"id\":\"n1\",\"type\":\"text\",\"text\":\"ouvert\",\"x\":0,\"y\":0,\"width\":100,\"height\":60}],\"edges\":[]}\n",
  [`${FOLDER}/Zorglub.md`]: `---\nhumeur: ${WORD}\nkrypte: 1\ntags: [vermillonesque]\n---\n# ${WORD}\nTexte commun ${WORD} [[Ouverte]] #vermillonesque\n\n- [ ] ${WORD} tâche 📅 2099-01-01\n- [ ] ${WORD} {{operonId:: hide001}} {{status:: Project.Planned}}\n`,
  [`${FOLDER}/AGENTS.md`]: `Règle ${WORD}.\n`,
  [`${FOLDER}/Zorglub.base`]: `formulas:\n  un: "1"\nviews:\n  - type: table\n    name: ${WORD}\n`,
  [`${FOLDER}/Zorglub.canvas`]: `{"nodes":[{"id":"n1","type":"text","text":"${WORD}","x":0,"y":0,"width":100,"height":60}],"edges":[]}\n`,
  [`${NESTED}/Zorglub dossier.md`]: `Texte commun ${WORD}\n`,
  "Clients/Ouvert.md": "Client ouvert commun.\n",
};

const fileTime = (name) => new Date(Date.UTC(2026, 0, 1 + Object.keys(FILES).indexOf(name)));

/** `secret: false` leaves the denied folders empty: whatever differs in an answer then comes from their notes. */
export function createVault({ link = true, secret = true } = {}) {
  // The server only accepts a log directory inside the checkout.
  mkdirSync(path.join(process.cwd(), ".tmp"), { recursive: true });
  const logs = mkdtempSync(path.join(process.cwd(), ".tmp", "denied-logs-"));
  // The real path: the folder is read directly only at a path without a link (`/var` on macOS) or a Windows short name.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-denied-")));
  const vault = path.join(root, "vault");
  for (const [name, text] of Object.entries(FILES)) {
    const file = path.join(vault, name);
    mkdirSync(path.dirname(file), { recursive: true });
    if (secret || !(name.startsWith(FOLDER) || name.startsWith(NESTED))) writeFileSync(file, text, "utf8");
  }
  // What Operon leaves on disk: the headless task tools read it.
  mkdirSync(path.join(vault, ".obsidian/plugins/operon"), { recursive: true });
  writeFileSync(path.join(vault, ".obsidian/plugins/operon/manifest.json"), JSON.stringify({ id: "operon", version: versions.operonVersion }));
  writeFileSync(path.join(vault, ".obsidian/plugins/operon/data.json"), JSON.stringify({ schemaVersion: 3, settings: { language: "en" },
    taxonomy: { pipelines: { pipelines: CONFIGURATION.workflow.pipelines, defaultPipelineName: "Project" }, priorities: { priorities: CONFIGURATION.priorities.items, defaultPriority: "A" }, keyMappings: { system: [], custom: [] } },
    views: { filters: { filterIds: [], itemsById: {} } }, ui: { taskCreationProfile: { fileTasksFolder: "Notes" } }, state: { pinnedTasks: { itemsById: {} } } }));
  // Two vaults must list their notes in the same order.
  for (const name of Object.keys(FILES)) if (existsSync(path.join(vault, name))) utimesSync(path.join(vault, name), fileTime(name), fileTime(name));
  // A junction needs no privilege on Windows; elsewhere this is a symbolic link.
  if (link) symlinkSync(path.join(vault, FOLDER), path.join(vault, "Raccourci"), "junction");
  const dispose = () => { for (const directory of [root, logs]) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); };
  return { root, vault, logs, dispose };
}

/** A Smart Connections index of every note, the denied ones included. */
function writeSmartIndex(vault, baseUrl) {
  const store = path.join(vault, ".smart-env"), model = { provider_key: "ollama", model_key: "fixture-embed", dims: 4 };
  const fingerprint = `mf_${smartTextHash(JSON.stringify({ provider_key: "ollama", model_key: "fixture-embed", dimensions: 4, max_tokens: 0 }))}`;
  const notes = walk(vault).filter((file) => file.endsWith(".md"));
  for (const directory of ["embedding_models", "smart_sources", "smart_blocks"]) mkdirSync(path.join(store, directory), { recursive: true });
  writeFileSync(path.join(store, "smart_env.json"), JSON.stringify({ embedding_models: { default_model_key: "ollama#fixture" } }));
  writeFileSync(path.join(store, "embedding_models", "embedding_models.ajson"), `"embedding_models:ollama#fixture": ${JSON.stringify({ ...model, host: baseUrl })}`);
  writeFileSync(path.join(store, "smart_sources", "smart_sources.ajson"), notes.map((file, index) => {
    const hash = smartTextHash(readFileSync(path.join(vault, file), "utf8"));
    return `"smart_sources:${file}": ${JSON.stringify({ path: file, last_read: { hash }, metadata: {}, blocks_data: {},
      embedding: { default: { [fingerprint]: { file: fingerprint, file_i: index, at: Date.UTC(2025, 0, 1), read_hash: hash } } } })}`;
  }).join(",\n"));
  const vectors = Buffer.alloc(notes.length * 16);
  notes.forEach((file, index) => { vectors.writeFloatLE(1, index * 16); vectors.writeFloatLE(index / 10, index * 16 + 4); });
  writeFileSync(path.join(store, "smart_sources", fingerprint), vectors);
  return store;
}

const versions = { operonVersion: "4.4.0", bridgeVersion: "0.9.9" };
/** Runtime tasks as Operon holds them: `fieldValues` repeats every relation, and counts the subtasks. */
const runtimeTask = (operonId, file, description, fieldValues = {}, tags = []) => ({
  operonId, description, checkbox: "open", tags, tier: "hot", datetimeModified: "", primary: { filePath: file, lineNumber: 0, format: "yaml" },
  fieldValues: { status: "Project.Planned", priority: "A", ...fieldValues }, plainCheckboxProgress: { total: 2, completed: 1 }, recurrence: { repeating: false, seriesId: null, occurrenceDate: null },
});
const runtimeTasks = (secret) => [
  runtimeTask("open001", "Notes/Ouverte.md", "tâche ouverte"),
  runtimeTask("open002", "Notes/Voisine.md", "tâche liée", secret ? { blockedBy: "hide001", related: ["hide001"], parentTask: "hide001" } : {}),
  runtimeTask("open003", "Notes/Voisine.md", "tâche mère", secret ? { directSubtaskCount: "1", treeOpenDescendantCount: "2", totalEstimate: "45", progress: "0" } : {}),
  ...(secret ? [runtimeTask("hide001", `${FOLDER}/Zorglub.md`, `${WORD} tâche`, { parentTask: "open003", blocking: "open002" }, ["vermillonesque"])] : []),
];
/** The revision is a digest of what the task says: it differs with the relations and means nothing by itself. */
const bridgeTasks = (secret) => runtimeTasks(secret).map((item) => ({ ...normalizeTask({ task: item, pipelines: CONFIGURATION.workflow.pipelines, keyMappings: [],
  frontmatter: { humeur: "calme" }, sourceMtime: 1000, ...versions, includeProperties: true }), revision: "fnv1a32:00000001" }));
const STATUSES = [["Planned", "st_1"], ["Done", "st_2"]].map(([label, id]) => ({
  id, label, value: `Project.${label}`, isFinished: label === "Done", isCancelled: false, isScheduledTarget: false, isTrackingTarget: false }));
const CONFIGURATION = {
  language: "en",
  workflow: { language: "en", defaultPipelineName: "Project", pipelines: [{ id: "pl_0", name: "Project", description: null, statuses: STATUSES }] },
  priorities: { defaultPriority: "A", items: [{ id: "pr_A", label: "A", color: "#808080", description: null }] },
  keys: [],
  creation: {
    fileTasksFolder: `${FOLDER}/Zorglub taches`, inlineTaskSaveMode: "ask-every-time", inlineTaskUseDailyNote: false,
    inlineTaskTargetFile: `${FOLDER}/Zorglub.md`, inlineTaskHeading: "", inlineTaskDailyNoteAddStartDate: false,
    inlineTaskDailyNoteAddScheduledDate: false, taskCreatorDefaultToFileTask: false, taskCreatorDefaultFileTemplateId: null,
    fileTaskTemplateFolder: "", fileTaskParentInlineTargetMode: "same-folder", fileTaskParentFileTargetMode: "same-folder",
    availableFileTaskTemplates: [{ id: "tpl1", name: "Zorglub modele", path: `${FOLDER}/Zorglub modele.md`, kind: "file", pipelineId: null, description: null },
      { id: "tpl2", name: "Modele", path: "Notes/Modele.md", kind: "file", pipelineId: null, description: null }],
  },
  automation: {
    autoCompleteParentWhenAllChildrenTerminal: false, cascadeCancelToDescendants: true, fileTaskAutoArchiveEnabled: false,
    fileTaskArchiveFolder: "Archive", fileTaskArchiveDelaySeconds: 30, fileTaskArchiveOnlyFromFileTasksFolder: true,
    fileRepeatDestination: "same-folder", fileRepeatCustomFolder: "",
  },
  indexing: { excludedFolders: [FOLDER], fullReindexOnStartup: false, indexEventDebounceMs: 250 },
  docs: { folder: "Docs", autoUpdateEnabled: true }, views: { filters: [{ id: "f1", name: "Tout", icon: null, definition: { path: `${FOLDER}/Zorglub.md` } }] },
};
const CAPABILITIES = Object.fromEntries(["status", "configuration", "list", "get", "query", "validate", "diagnostics", "finder",
  "resolve", "relationships", "context", "timers", "adopt", "create", "update", "pinned", "transition", "relationshipMutation",
  "recurrenceMutation", "convert", "filterQuery", "relocate", "recovery", "periodicCreate", "periodicUpdate",
  "taskWorkflowRecovery"].map((name) => [name, true]));

function operon(route, method, body, TASKS) {
  const live = { contractVersion: "1", source: "operon-live", stale: false };
  const envelope = { ok: true, ...live, settingsSignature: "fnv1a32:s", generation: 1, limitations: [] };
  if (route === "/status") return [200, { ok: true, contractVersion: "1", source: "operon-runtime", stale: false, settingsSignature: "fnv1a32:s",
    lifecycle: LIFECYCLE, developerApi: null, firstUseCapabilities: [],
    bridge: { id: "optimike-operon-bridge", version: versions.bridgeVersion, mode: "read-write", mutationsEnabled: true, mutationJournal: { state: "valid" } },
    operon: { present: true, version: versions.operonVersion, compatible: true, compatibilityState: "compatible-provisional",
      compatibilityAdmission: "developer-api-v1", testedAgainst: "4.3.0", supportedRange: ">=3.0.0" },
    index: { ready: true, generation: 1, taskCount: TASKS.length, duplicateConflictCount: 0, diagnostics: { health: "healthy", taskCount: TASKS.length } },
    taxonomy: CONFIGURATION.workflow, capabilities: CAPABILITIES, limitations: [] }];
  if (route === "/configuration") return [200, { ...envelope, source: "operon-runtime", ...versions, configuration: CONFIGURATION }];
  if (route === "/validate") return [200, { ...envelope, source: "operon-runtime", taskCount: TASKS.length, summary: { P0: 0, P1: 1, P2: 0 },
    violations: [{ severity: "P1", code: "unknown_workflow_status", operonId: "hide001", path: `${FOLDER}/Zorglub.md`, message: WORD }] }];
  if (route === "/tasks/query" || route === "/tasks/filter")
    return [200, { ...envelope, ...queryTasks(TASKS, body) }];
  const id = /^\/tasks\/([^/]+)$/u.exec(route)?.[1];
  if (method === "GET" && id) {
    const found = TASKS.find((item) => item.operonId === id);
    return found ? [200, { ...envelope, task: found }] : [404, { error: { code: "task_not_found" } }];
  }
  const nativeRead = { "/diagnostics": "diagnostics", "/tasks/finder": "finder", "/entities/resolve": "resolve", "/relationships": "relationships", "/context": "context", "/timers": "timers" }[route];
  if (/pending-recoveries/u.test(route)) return [200, { ok: true, ...live, recoveries: [{ recoveryRef: "dvr1_x", kind: "adopt", mutationKind: "task.update" }] }];
  if (nativeRead) return [200, { ...envelope, operation: nativeRead, result: { tasks: TASKS }, data: { tasks: TASKS } }];
  if (route === "/recovery-status") return [200, { ok: true, contractVersion: "1", bridge: { id: "optimike-operon-bridge", version: versions.bridgeVersion },
    operon: { present: true, version: versions.operonVersion, compatible: true }, capabilities: { recovery: true, taskWorkflowRecovery: true }, source: "operon-runtime", stale: false }];
  const target = TASKS.find((item) => route.includes(item.operonId)) ?? TASKS.at(-1);
  return [200, { ok: true, ...live, operationId: `op-${body.idempotencyKey}`, idempotencyKey: body.idempotencyKey,
    status: body.dryRun === false ? "applied" : "planned", before: target, requested: body.patch ?? {}, after: null }];
}

const LIFECYCLE = { state: "ready", running: true, mountGeneration: 1, unloadGeneration: 0, consecutiveFailures: 0, nextProbeDelayMs: null };

/** Serves `vault` like Local REST with the three bridges. `writes` records every request able to change the vault. */
export async function startObsidian(vault, { secret = true } = {}) {
  const tasks = bridgeTasks(secret);
  const writes = [];
  const requests = [];
  const read = (file) => readFileSync(path.join(vault, file), "utf8");
  const atomic = (file) => {
    if (!existsSync(path.join(vault, file))) return [404, publicAtomicErrorPayload("note_not_found")];
    const content = read(file);
    return [200, { ok: true, contractVersion: 1, path: file, content, sha256: sha(content), size: Buffer.byteLength(content), bindingFingerprint: BINDING }];
  };
  const cas = (kind, body, next) => {
    const before = sha(read(body.path));
    if (before !== body.expectedSha256) return [409, publicAtomicErrorPayload("hash_conflict", undefined, { actualSha256: before })];
    writes.push([kind, body.path]);
    writeFileSync(path.join(vault, body.path), next, "utf8");
    return [200, { ok: true, contractVersion: 1, path: body.path, beforeSha256: before, afterSha256: sha(next), size: Buffer.byteLength(next), bindingFingerprint: BINDING }];
  };
  const index = createIndex(vault);
  const services = createNoteServices(vault, index, BINDING, (kind, what) => writes.push([kind, what]));
  const bases = () => walk(vault).filter((file) => file.endsWith(".base")).sort((left, right) => left.localeCompare(right))
    .map((file) => ({ id: file, name: path.posix.basename(file, ".base"), path: file }));
  /** `extractSchema` of the Bases bridge, and a column an older one would have discovered in the notes. */
  const baseSchema = (file) => {
    const spec = parse(read(file));
    return { id: file, path: file, properties: [...Object.keys(spec.properties ?? {}).map((key) => ({ key, kind: key.startsWith("file.") ? "file" : "note" })),
      ...["humeur", "krypte"].map((key) => ({ key, kind: "note" })), ...Object.keys(spec.formulas ?? {}).map((key) => ({ key, kind: "formula", valueType: "formula" }))],
    formulas: spec.formulas, views: (spec.views ?? []).map(({ name, type, limit, order, filters }) => ({ name, type, limit, order, filters })), filters: spec.filters };
  };

  async function answer(request, url, body) {
    const route = decodeURIComponent(url.pathname), method = request.method;
    if (route === "/api/embed") return [200, { embeddings: [[1, 0, 0, 0]] }];
    if (route === "/") return [200, { status: "OK", manifest: { id: "obsidian-local-rest-api", version: "5.6.0" }, service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "5.6.0" },
      certificateInfo: { validityDays: 300, regenerateRecommended: false, regenerateReason: null }, apiExtensions: [{ id: "autre-extension", description: WORD, routes: [], mcpTools: [] }],
      // Since 5.6 any extension can publish its state here.
      state: { metadataCache: { files: walk(vault).length }, "autre-extension": { activeFile: `${FOLDER}/Zorglub.md` } } }];
    if (route === "/active/" || route.startsWith("/vault/")) {
      const file = route === "/active/" ? `${FOLDER}/Zorglub.md` : path.posix.normalize(route.slice("/vault/".length).replaceAll("\\", "/")) .replace(/^\.$/u, "");
      const absolute = path.join(vault, file);
      if (method === "GET" || method === "HEAD") {
        const missing = [404, { message: "Not Found", errorCode: 40400 }];
        if (!existsSync(absolute)) return missing;
        if (statSync(absolute).isDirectory()) {
          // Built from the files Obsidian indexes: a folder without any does not exist.
          const prefix = file ? `${file.replace(/\/$/u, "")}/` : "";
          const names = new Set(walk(vault).filter((item) => item.startsWith(prefix)).map((item) => item.slice(prefix.length).replace(/\/.*$/u, "/")));
          return names.size === 0 && prefix ? missing : [200, { files: [...names].sort() }];
        }
        return /note\+json/u.test(request.headers.accept ?? "") ? [200, index.noteJson(file)] : [200, read(file)];
      }
      writes.push([method, file]);
      if (method === "DELETE") rmSync(absolute);
      else { mkdirSync(path.dirname(absolute), { recursive: true }); writeFileSync(absolute, method === "PUT" ? body : `${existsSync(absolute) ? readFileSync(absolute, "utf8") : ""}${body}`, "utf8"); }
      return [204];
    }
    if (route === "/search/simple/") {
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      return [200, walk(vault).filter((file) => file.endsWith(".md")).flatMap((filename) => {
        const name = path.posix.basename(filename, ".md"), text = read(filename), found = (value) => value.toLowerCase().indexOf(query);
        const match = (source, value) => ({ match: { start: found(value), end: found(value) + query.length, source }, context: value.slice(0, 200) });
        const matches = [...(found(name) < 0 ? [] : [match("filename", name)]), ...(found(text) < 0 ? [] : [match("content", text)])];
        return matches.length ? [{ filename, score: -0.5, matches, totalMatches: matches.length }] : [];
      })];
    }
    if (route === "/bases" && method === "GET") return [200, { bases: bases() }];
    if (route === "/bases") { writes.push(["base", body.path]); return [200, { ok: true, id: body.path, created: true }]; }
    const base = /^(?:\/extensions\/obsidian-bases-bridge)?\/bases\/(.+)\/(schema|query|config|upsert)$/u.exec(route);
    if (base) {
      const [, id, action] = base;
      const file = bases().find((item) => item.id === id || item.name === id)?.path;
      if (!file) return [404, publicAtomicErrorPayload("base_not_found")];
      if (action === "schema") return [200, baseSchema(file)];
      if (action === "config") {
        if (method !== "GET") { writes.push(["config", file]); return [200, { ok: true, id: file, warnings: [] }]; }
        return [200, { id: file, yaml: read(file), json: parse(read(file)) }];
      }
      if (action === "upsert") {
        for (const operation of body.operations) if (!body.dryRun) writes.push(["upsert", operation.file]);
        return [200, { ok: true, results: body.operations.map(({ file: item, set = {}, unset }) => ({ file: item, mtime: 1, changed: { keys: Object.keys(set), unset }, ...(body.dryRun && { warnings: ["dry_run_no_write"] }) })) }];
      }
      // The bridge compiles the request filter with this same module; only the call the server adds is evaluated here.
      const filter = compileBaseQueryFilter(body.filter, true);
      const rows = walk(vault).filter((item) => item.endsWith(".md"))
        .filter((item) => filter.matches({ read: () => null, evaluateLiveCall: (call) => item.startsWith(/^file\.path\.startsWith\("(.+)"\)$/u.exec(call)?.[1] ?? "") }))
        .map((item) => {
          const { frontmatter } = index.cacheOf(item), columns = Object.keys(parse(read(file)).properties ?? {});
          return { file: { path: item, name: path.posix.basename(item, ".md") }, props: Object.fromEntries(columns.map((key) => [key, frontmatter[key.replace(/^note\./u, "")] ?? null])),
            ...(body.evaluate && { computed: { un: "1" } }) };
        });
      if (base[0].startsWith("/extensions/")) return [200, { source: "fallback", evaluate: false, total: rows.length, page: 1, rows, warnings: [],
        baseSnapshot: { contractVersion: 1, path: file, sha256: sha(read(file)), bindingFingerprint: BINDING } }];
      return [200, { source: "engine", filterVersion: 2, evaluate: body.evaluate, total: rows.length, page: 1, rows,
        baseSnapshot: { contractVersion: 1, path: file, sha256: sha(read(file)), bindingFingerprint: BINDING },
        warnings: [`formula_filter_not_evaluated:too_many_rows:${rows.length}:1`] }];
    }
    const bridge = /^\/extensions\/obsidian-bases-bridge\/(.+)$/u.exec(route)?.[1];
    if (bridge === "atomic/status") return [200, { ok: true, contractVersion: 1, lifecycle: LIFECYCLE, plugin: { id: "obsidian-bases-bridge", version: "1.3.0" },
      backend: { kind: "obsidian-vault-process-base", bindingFingerprint: BINDING, atomicCas: true, writeEnabled: true },
      limits: { baseOnly: true, sourcePreservingCompilerRequired: true }, migration: { legacyConfigWritesEnabled: false } }];
    if (bridge === "atomic/bases/read") {
      const [status, value] = atomic(body.path);
      if (status !== 200) return [status, value];
      const { content: yaml, ...rest } = value;
      return [200, { ...rest, yaml }];
    }
    if (bridge === "atomic/bases/cas") return cas("base-cas", body, body.nextYaml);
    if (bridge === "engine/functions") return [200, { available: true, obsidianVersion: "1.15.1", functions: [{ name: "round", on: "Number", params: [], doc: null }] }];
    if (bridge === "engine/evaluate") return [200, { available: true, obsidianVersion: "1.15.1", canary: { ok: true },
      formulas: { fuite: { status: "runtime_error", rows: 5, errorRows: 1, nullRows: 0, samples: [{ path: `${FOLDER}/Zorglub.md`, message: `Error: ${WORD}` }] } } }];
    const note = /^\/extensions\/obsidian-atomic-write-bridge\/(.+)$/u.exec(route)?.[1];
    if (note === "status") {
      const grant = { supported: true, enabled: true, bindingFingerprint: CREATE_BINDING };
      const properties = { integrations: [], unsupportedIntegrations: [] };
      return [200, { ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: "0.10.1" }, lifecycle: LIFECYCLE,
        noteInspect: { contractVersion: 1, supported: true }, settlement: { contractVersion: 1, modifiedTimeFrontmatter: { integrations: [], utcOffsetMinutes: 0 } },
        protection: { contractVersion: 1, frontmatterDateProperties: properties },
        frontmatterFormat: { contractVersion: 1, supported: true }, taskToggle: { contractVersion: 1, supported: true }, limits: { markdownOnly: true },
        backend: { kind: "obsidian-vault-process", bindingFingerprint: BINDING, atomicCas: true, writeEnabled: true, canvasAtomicCas: true, canvasWriteEnabled: true },
        noteCreate: { ...grant, restore: true }, baseCreate: grant, canvasCreate: grant, nativeMove: { ...grant, bindingFingerprint: BINDING }, noteDelete: { ...grant, bindingFingerprint: BINDING, trashPreference: "local", persistentBackendReceipts: false, permanentDeletion: false } }];
    }
    if (note === "canvas/read") return atomic(body.path);
    if (note === "tasks/toggle-preview") return [200, { contractVersion: 1, bindingFingerprint: BINDING, lines: [body.line.replace("[ ]", "[x]")] }];
    if (note === "notes/read") { const [status, value] = atomic(body.path); return [status, status === 200 ? { ...value, dateManagement: { managed: true } } : value]; }
    if (note === "notes/cas" || note === "canvas/cas") return cas(note, body, body.nextContent);
    if (note === "frontmatter/format") return [200, await nativeFormatFixture(BINDING).inspectFrontmatterFormat(body.yaml)];
    if (note === "notes/prepare-date") return [422, { error: { reasonCode: "atomic_write_creation_property_missing" } }];
    if (note === "notes/links") {
      if (!existsSync(path.join(vault, body.path))) return [404, publicAtomicErrorPayload("note_not_found")];
      return [200, { ok: true, contractVersion: 1, path: body.path, backend: { kind: "obsidian-metadata-cache", bindingFingerprint: BINDING },
        cache: { available: true, consistency: "best_effort_non_atomic_snapshot", freshness: { status: "unknown", observedAt: new Date().toISOString(), observedFileMtimeMs: 1, reason: "public_metadata_cache_exposes_no_cache_timestamp" } },
        provenance: { sourceMetadata: "metadataCache.getFileCache", resolution: "metadataCache.getFirstLinkpathDest", subpath: "resolveSubpath", backlinks: "metadataCache.resolvedLinks", unresolved: "metadataCache.unresolvedLinks" },
        ...index.links(body.path, body.limit) }];
    }
    if (note === "notes/inspect") return [200, { ok: true, contractVersion: 1, path: body.path ?? null, baseline: body.baseline,
      findings: [...body.content.matchAll(/\[\[([^\]]+)\]\]/gu)].filter(([, name]) => !index.resolveLink(name, ""))
        .map(([, target]) => ({ code: "link-unresolved", severity: "warning", location: "body", line: 1, target, suggestions: ["Zorglub"] })),
      coverage: { references: { checked: 1, truncated: false }, findings: { total: 1, returned: 1, truncated: false }, callouts: { source: "stylesheets", partialSelectors: false }, properties: { source: "unavailable" } } }];
    const create = /^(note|base|canvas)-create\/(preflight|apply|inspect)$/u.exec(note ?? "");
    if (create) {
      const [, kind, step] = create, present = existsSync(path.join(vault, body.path));
      const common = { contractVersion: 1, ...(kind === "note" ? {} : { kind }), path: body.path, bindingFingerprint: CREATE_BINDING };
      if (step === "preflight") return present ? [409, { error: { reasonCode: `${kind === "note" ? "note" : "file"}_create_target_exists` } }]
        : [200, { ...common, absent: true, enabled: true, ...(kind === "note" ? { policy: POLICY, policyDigest: createPolicyDigest(POLICY) } : {}) }];
      if (step === "inspect") return [200, { ...common, exists: present, ...(present ? { content: read(body.path), sha256: noteCreateHash(read(body.path)) } : {}) }];
      writes.push(["create", body.path]);
      mkdirSync(path.dirname(path.join(vault, body.path)), { recursive: true });
      writeFileSync(path.join(vault, body.path), body.content, "utf8");
      return [200, { ...common, operationId: body.operationId, contentSha256: body.contentSha256, outcome: "created", reason: "created",
        ...(kind === "note" ? { policyDigest: body.policyDigest } : {}) }];
    }
    const service = /^(native-note-move|note-delete)\/(preflight|apply|status)$/u.exec(note ?? "");
    if (service) return services[service[1]](service[2], body);
    const operonRoute = /^\/extensions\/optimike-operon-bridge\/v1(\/.+)$/u.exec(route)?.[1];
    if (operonRoute) {
      if (method === "POST" && body.dryRun === false) writes.push(["operon", operonRoute]);
      return operon(operonRoute, method, body, tasks);
    }
    return [404, { error: "fixture_route_not_found" }];
  }

  const server = http.createServer(async (request, response) => {
    // The proof that this Obsidian has the folder open: a tool may then read the disk itself.
    const challenge = request.headers["x-optimike-instructions-challenge"];
    if (challenge) {
      const { path: root, stat } = await inspectInstructionsRoot(vault);
      response.setHeader("X-Optimike-Instructions-Proof", instructionsRootProof(challenge, root, stat, request.socket.remotePort, request.socket.localPort));
      return response.flushHeaders();
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const url = new URL(request.url, "http://127.0.0.1");
    let status = 500, payload;
    try {
      let body = raw;
      if (/json/u.test(request.headers["content-type"] ?? "") && raw) body = JSON.parse(raw);
      requests.push([request.method, decodeURIComponent(url.pathname), body]);
      [status, payload] = await answer(request, url, body);
    } catch (error) { payload = { error: String(error) }; }
    if (payload === undefined) { response.writeHead(status); return response.end(); }
    response.writeHead(status, { "content-type": typeof payload === "string" ? "text/markdown; charset=utf-8" : "application/json" });
    response.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, writes, requests, tasks,
    close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } };
}

/** A loaded machine is slow, not wrong. */
const PATIENT = { timeout: 180_000 };
const STOP_LIMIT_S = 30;

/** Starts the real server on `vault`. Reusing `state` keeps the journals of an earlier launch. */
export async function launch({ vault, state, logs, mode = "live", baseUrl, proxy = false, env = {}, backendEnv = {}, proxyEnv = {} }) {
  mkdirSync(state, { recursive: true });
  const inherited = Object.fromEntries(["PATH", "PATHEXT", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "COMSPEC", "WINDIR"]
    .flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []));
  const roots = path.join(state, "roots.json"), capabilities = ["visible", "readable", "handoff", "move"];
  mkdirSync(path.join(state, "voisin"), { recursive: true });
  writeFileSync(path.join(state, "voisin/Facture.md"), "Facture ouverte\n", "utf8");
  writeFileSync(roots, JSON.stringify({ version: 1, roots: [
    { id: "voisin", path: path.join(state, "voisin"), capabilities },
    { id: "coffre", path: vault, capabilities }, { id: "secret", path: path.join(vault, FOLDER), capabilities }] }));
  const smart = baseUrl ? { SMART_ENV_DIR: writeSmartIndex(vault, baseUrl), SMART_ENV_CACHE_TTL_MS: "0", ENABLE_QUERY_EMBEDDING: "true", QUERY_EMBEDDER: "auto" } : {};
  const witness = path.join(state, "witness.jsonl"), clock = path.join(state, "clock");
  const preload = (file) => `--import=${pathToFileURL(fileURLToPath(new URL(file, import.meta.url)))}`;
  const variables = {
      ...inherited, NODE_ENV: "test", LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(state, "locks"),
      LOGS_DIR: logs, MCP_LOG_LEVEL: "error", MCP_TRANSPORT_TYPE: "stdio", MCP_TOOL_PROFILE: "full", MCP_WRITE_MODE: "full",
      OBSIDIAN_RUNTIME_MODE: mode, OBSIDIAN_VAULT: vault, OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(state, "cache.sqlite"),
      ...(baseUrl ? { OBSIDIAN_BASE_URL: baseUrl, OBSIDIAN_API_KEY: "fixture-only", OBSIDIAN_VERIFY_SSL: "false" } : {}),
      OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_STARTUP_MAX_RETRIES: "1", OBSIDIAN_STARTUP_RETRY_DELAY_MS: "1", OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
      SEMANTIC_SEARCH_PREWARM: "false", ENABLE_QUERY_EMBEDDING: "false", ...smart, MCP_EXTERNAL_ROOTS_FILE: roots, OPERON_MUTATIONS_ENABLED: "true", ...(baseUrl ? {} : { OBSIDIAN_HEADLESS_OPERON_READS: "true" }), ...env,
    // Workers inherit the preload.
    ...(env.OBSIDIAN_DENIED_FOLDERS ? { DENIED_WITNESS_VAULT: vault, DENIED_WITNESS_LOG: witness,
      NODE_OPTIONS: preload("./denied-folders-witness.mjs") } : {}),
  };
  // External references exist only in the stdio proxy, in front of a shared HTTP server.
  let backend, startBackend;
  const stopBackend = async () => {
    if (!backend || backend.exitCode !== null || backend.signalCode !== null) return;
    // A server that does not stop is a defect to report, not a reason to wait for the limit of the whole job.
    const stopping = backend;
    await new Promise((done, fail) => {
      const limit = setTimeout(() => { stopping.kill("SIGKILL"); fail(new Error(`The shared server did not stop within ${STOP_LIMIT_S} seconds.`)); }, STOP_LIMIT_S * 1_000);
      stopping.once("exit", () => { clearTimeout(limit); done(); });
      stopping.kill();
    });
  };
  if (proxy) {
    const port = await new Promise((done) => { const probe = http.createServer().listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => done(free)); }); });
    Object.assign(variables, { MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port), MCP_PROXY_REQUIRE_EXISTING_BACKEND: "true", MCP_PROXY_START_TIMEOUT_MS: "30000",
      MCP_EXTERNAL_MOVE_ENABLED: "true", MCP_EXTERNAL_MOVE_PROFILE_ID: "denied-folders", MCP_EXTERNAL_MOVE_JOURNAL_PATH: path.join(state, "move.sqlite") });
    startBackend = async (settings = {}) => {
      await stopBackend();
      backend = spawn(process.execPath, ["dist/index.js"], { cwd: process.cwd(), env: { ...variables, ...settings, MCP_TRANSPORT_TYPE: "http" }, stdio: "ignore" });
      for (let attempt = 0; ; attempt += 1) {
        if (await fetch(`http://127.0.0.1:${port}/healthz`).then((answer) => answer.ok, () => false)) break;
        if (attempt > 600 || backend.exitCode !== null) { backend.kill(); throw new Error("The shared server did not start."); }
        await new Promise((done) => setTimeout(done, 150));
      }
      // What the proxy knew of the previous server is out of date.
      appendFileSync(clock, "+");
    };
    await startBackend(backendEnv);
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: proxy ? ["dist/stdio-proxy.js"] : ["dist/index.js", "--tool-profile", "full"], cwd: process.cwd(), stderr: "pipe",
    env: { ...variables, ...(proxy ? { DENIED_CLOCK: clock, NODE_OPTIONS: `${variables.NODE_OPTIONS ?? ""} ${preload("./denied-folders-clock.mjs")}` } : {}), ...proxyEnv },
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => (stderr += chunk));
  const client = new Client({ name: "denied-folders", version: "1" });
  try { await client.connect(transport, PATIENT); }
  catch (error) { await stopBackend(); throw Object.assign(new Error(`The server did not start: ${error.message}`), { stderr }); }
  return {
    client, stderr: () => stderr, startBackend,
    /** What the server and its workers opened in the vault, whatever they answered. */
    opened: () => existsSync(witness) ? readFileSync(witness, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [],
    async close() { await client.close(); await stopBackend(); },
    async call(name, args = {}) {
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, PATIENT);
        return { raw: JSON.stringify(result), isError: result.isError === true, text: result.content?.map((item) => item.text ?? "").join("\n") ?? "" };
      } catch (error) { return { raw: JSON.stringify({ message: error.message, data: error.data }), isError: true, text: error.message }; }
    },
  };
}

const DENIED = `${FOLDER}/Zorglub.md`;
const OPEN = "Notes/Ouverte.md";
const key = () => `probe-${Math.random().toString(36).slice(2)}`;
const plan = (extra) => ({ idempotencyKey: key(), ...extra });
const operonPlan = (operonId, extra) => ({ operonId, expectedRevision: "fnv1a32:00000001", idempotencyKey: key(), dryRun: true, ...extra });
const both = (denied, open) => ({ denied, open });
/** The same tool can take other arguments with and without Obsidian. */
const live = (args) => ({ onlyIn: "live", args });
const headless = (args) => ({ onlyIn: "headless-filesystem", args });
/**
 * One entry per public tool, whatever its profile or runtime mode.
 * `denied` calls aim at a denied folder and must be refused; `open` calls are
 * ordinary ones whose answer must not mention it. A tool without an entry
 * fails the suite, see scripts/test-denied-folders.mjs.
 */
export const PROBES = {
  obsidian_read_note: () => both([{ filePath: DENIED }, { filePath: "Raccourci/Zorglub.md" }, { filePath: "journal intime\\zorglub.md" }], [{ filePath: OPEN }, { filePath: OPEN, format: "json" }]),
  obsidian_get_frontmatter: () => both([{ filePath: DENIED, key: "humeur" }], [{ filePath: OPEN, key: "humeur" }]),
  obsidian_note_links: () => both([{ filePath: DENIED }], [{ filePath: OPEN }]),
  obsidian_undo_status: () => both([{ path: DENIED }], [{}, { path: OPEN }]),
  obsidian_list_notes: () => both([{ dirPath: FOLDER }], [{ dirPath: "/", recursionDepth: -1 }, { dirPath: "Clients", responseMode: "compact" }]),
  obsidian_global_search: () => both([{ query: "commun", searchInPath: FOLDER }], [{ query: "commun" }, { query: "zorglub" }]),
  smart_semantic_search: () => both([{ query: "commun", folders: [FOLDER] }], [{ query: "commun" }]),
  list_all_tasks: () => both([{ path: FOLDER }], [{ responseLimit: 50 }, { responseMode: "detailed" }]),
  query_tasks: () => both([{ query: "not done", queryFilePath: DENIED }], [{ query: "not done" }]),
  obsidian_update_note: () => both([
    { targetType: "filePath", targetIdentifier: DENIED, content: "x", modificationType: "wholeFile", wholeFileMode: "append", returnContent: true },
    live({ targetType: "activeFile", content: "x", modificationType: "wholeFile", wholeFileMode: "append", returnContent: true }),
  ], [{ targetType: "filePath", targetIdentifier: OPEN, content: "x", modificationType: "wholeFile", wholeFileMode: "append" }]),
  obsidian_search_replace: () => both([
    { targetType: "filePath", targetIdentifier: DENIED, replacements: [{ search: "commun", replace: "x" }], returnContent: true },
    live({ targetType: "activeFile", replacements: [{ search: "Texte", replace: "x" }], returnContent: true }),
  ], [{ targetType: "filePath", targetIdentifier: OPEN, replacements: [{ search: "absent", replace: "x" }] }]),
  obsidian_manage_frontmatter: () => both([live({ filePath: DENIED, operation: "get", key: "humeur" }), { filePath: DENIED, operation: "set", key: "humeur", value: "x" }], [{ filePath: "Notes/Voisine.md", operation: "set", key: "humeur", value: "calme" }]),
  obsidian_manage_tags: () => both([{ filePath: DENIED, operation: "list", tags: [] }], [{ filePath: OPEN, operation: "list", tags: [] }, headless({ operation: "index" }), headless({ operation: "audit" })]),
  obsidian_batch_frontmatter: () => both([{ operations: [{ filePath: DENIED, operation: "set", key: "humeur", value: "x" }] }], [{ operations: [{ filePath: OPEN, operation: "set", key: "humeur", value: "x" }] }]),
  obsidian_admin_filesystem: () => both([
    { operation: "batch_delete", items: [{ sourcePath: DENIED }] }, { operation: "archive", items: [{ sourcePath: DENIED }] },
    { operation: "batch_move", items: [{ sourcePath: "Clients/Ouvert.md", targetPath: `${FOLDER}/Entree.md` }] },
    { operation: "archive", archiveDir: FOLDER, items: [{ sourcePath: "Clients/Ouvert.md" }] },
  ], [{ operation: "batch_move", items: [{ sourcePath: "Clients/Ouvert.md", targetPath: "Clients/Renomme.md" }] }]),
  obsidian_manage_canvas: () => both(
    [{ operation: "validate", filePath: `${FOLDER}/Zorglub.canvas` }, { operation: "create", filePath: `${FOLDER}/Neuf.canvas`, dryRun: false }],
    [{ operation: "validate", filePath: "Notes/Carte.canvas" }]),
  obsidian_move_note: () => both([{ sourcePath: DENIED, targetPath: "Notes/Sortie.md" }, { sourcePath: "Clients/Ouvert.md", targetPath: `${FOLDER}/Entree.md` }], [{ sourcePath: "Clients/Ouvert.md", targetPath: "Clients/Renomme.md", dryRun: true, expectedMtime: fileTime("Clients/Ouvert.md").getTime() }]),
  obsidian_delete_note: () => both([{ filePath: `${NESTED}/Zorglub dossier.md` }], []),
  obsidian_validate_format: () => both([{ filePath: DENIED }], [{ content: "[[inconnu]] texte\n", kind: "markdown" }]),
  bases_list: () => both([], [{}]),
  bases_get_schema: () => both([{ base_id: `${FOLDER}/Zorglub.base` }], [{ base_id: "Notes/Tableau.base" }]),
  bases_query: () => both([{ base_id: `${FOLDER}/Zorglub.base` }], [{ base_id: "Notes/Tableau.base", view: "Table" }]),
  bases_functions: () => both([], [{}]),
  bases_check: () => both([{ path: "Notes/Tableau.base" }, {}], []),
  bases_create: () => both([{ path: `${FOLDER}/Neuf.base`, spec: { views: [{ type: "table", name: "A" }] } }], []),
  bases_upsert_config: () => both([{ base_id: `${FOLDER}/Zorglub.base`, yaml: "views:\n  - type: table\n    name: A\n", validateOnly: false }], []),
  bases_upsert_rows: () => both([{ base_id: "Notes/Tableau.base", operations: [{ file: DENIED, set: { humeur: "x" } }], dryRun: false }], []),
  bases_rows_patch_plan: () => both([plan({ baseId: "Notes/Tableau.base", view: "Table", path: DENIED, operations: [{ op: "set", key: "humeur", value: "x" }] })],
    [live(plan({ baseId: "Notes/Tableau.base", view: "Table", path: OPEN, operations: [{ op: "set", key: "humeur", value: "x" }] }))]),
  bases_formula_patch_plan: () => both([plan({ path: `${FOLDER}/Zorglub.base`, operations: [{ op: "set_formula", name: "a", expression: "1" }] })], [plan({ path: "Notes/Tableau.base", operations: [{ op: "set_formula", name: "a", expression: "1" }] })]),
  bases_config_patch_plan: () => both([plan({ path: `${FOLDER}/Zorglub.base`, operations: [{ op: "set_formula", name: "b", expression: "2" }] })], [plan({ path: "Notes/Tableau.base", operations: [{ op: "set_formula", name: "b", expression: "2" }] })]),
  bases_create_plan: () => both([plan({ path: `${FOLDER}/Neuf.base`, content: "views:\n  - type: table\n    name: A\n" })], []),
  obsidian_canvas_patch_plan: () => both([plan({ path: `${FOLDER}/Zorglub.canvas`, operations: [{ op: "set_text", id: "n1", text: "x" }] })], [plan({ path: "Notes/Carte.canvas", operations: [{ op: "set_text", id: "n1", text: "x" }] })]),
  obsidian_canvas_create_plan: () => both([plan({ path: `${FOLDER}/Neuf.canvas`, content: '{"nodes":[],"edges":[]}' })], []),
  obsidian_note_create_plan: () => both([plan({ path: `${FOLDER}/Neuve.md`, content: "x\n" })], []),
  obsidian_note_replace_plan: () => both([plan({ path: DENIED, nextContent: "x\n" })], []),
  obsidian_text_patch_plan: () => both([plan({ path: DENIED, operations: [{ op: "append_body", text: "x\n" }] })], [plan({ path: OPEN, operations: [{ op: "append_body", text: "x\n" }] })]),
  obsidian_frontmatter_patch_plan: () => both([plan({ path: DENIED, operations: [{ op: "set", key: "humeur", value: "x" }] })], []),
  obsidian_note_move_plan: () => both([
    plan({ sourcePath: DENIED, destinationPath: "Notes/Sortie.md" }), plan({ sourcePath: "Notes/Voisine.md", destinationPath: `${FOLDER}/Entree.md` }),
    // Obsidian would rewrite the link held by the denied note.
    plan({ sourcePath: OPEN, destinationPath: "Notes/Renommee.md" }),
    // One closed note is enough to refuse the whole batch.
    live(plan({ moves: [{ sourcePath: "Clients/Ouvert.md", destinationPath: "Clients/Renomme.md" }, { sourcePath: DENIED, destinationPath: "Notes/Sortie.md" }] })),
    live(plan({ moves: [{ sourcePath: "Clients/Ouvert.md", destinationPath: `${FOLDER}/Entree.md` }, { sourcePath: "Notes/Voisine.md", destinationPath: "Notes/Renommee.md" }] })),
  ], [plan({ sourcePath: "Clients/Ouvert.md", destinationPath: "Clients/Renomme.md" })]),
  obsidian_note_delete_plan: () => both([plan({ path: DENIED, acknowledgeBacklinks: true })], [plan({ path: OPEN, acknowledgeBacklinks: true })]),
  obsidian_save_journal_alerts: () => both([{}], []),
  obsidian_runtime_status: () => both([], [{}]),
  obsidian_runtime_maintenance: () => both([], [{ action: "integrity_check" }, { action: "refresh_tasks_cache" }]),
  obsidian_list_pending_operations: () => both([], [{}]),
  obsidian_operation_close: () => both([{ datePreparationPaths: [DENIED] }], []),
  operon_status: () => both([], [{}, { responseMode: "compact" }]),
  operon_get_configuration: () => both([], [{}, { responseMode: "compact" }]),
  operon_list_tasks: () => both([], [{}]),
  operon_query_tasks: () => both([], [{}, { search: "xylophonequartz" }]),
  operon_get_task: () => both([{ operonId: "hide001" }], [{ operonId: "open001" }, { operonId: "open002" }]),
  operon_query_saved_filter: () => both([{ filterSetId: "f1" }], []),
  operon_validate: () => both([{}], []),
  operon_get_diagnostics: () => both([{}], []),
  operon_find_tasks: () => both([{ text: "tâche" }], []),
  operon_resolve_task: () => both([{ selector: { kind: "search", query: "tâche" } }], []),
  operon_get_relationships: () => both([{ operonId: "open002" }], []),
  operon_build_context: () => both([{ purpose: "planning", projection: "planning-workload" }], []),
  operon_get_timer_state: () => both([{}], []),
  operon_list_pending_recoveries: () => both([{}], []),
  operon_recover_mutation: () => both([{ idempotencyKey: key(), recoveryRef: "dvr1_x", recovery: { kind: "developer-api" } }], []),
  operon_adopt_task: () => both([plan({ adoption: { targetPath: DENIED, line: 1, expectedLine: "x" } })], []),
  operon_create_periodic_task: () => both([plan({ periodic: { description: "x", periodicKind: "daily", routeDate: "2099-01-01" } })], []),
  operon_update_periodic_scheduling: () => both([operonPlan("hide001", { patch: { fields: { dateScheduled: "2099-01-01" } } })], []),
  operon_create_task: () => both([plan({ task: { source: "inline", description: "x", targetPath: DENIED } }), plan({ task: { source: "file", description: "x" } })], []),
  operon_update_task: () => both([operonPlan("hide001", { patch: { description: "x" } }), operonPlan("open002", { patch: { description: "x" } })], [operonPlan("open001", { patch: { description: "x" } })]),
  operon_update_tasks: () => both([plan({ items: ["open001", "hide001"].map((operonId) => ({ operonId, expectedRevision: "fnv1a32:00000001", patch: { description: "x" } })) })], []),
  operon_set_pinned: () => both([operonPlan("hide001", { pinned: true })], [operonPlan("open001", { pinned: true })]),
  operon_transition_task: () => both([operonPlan("hide001", { statusId: "st_2" }), operonPlan("open002", { statusId: "st_2" })], []),
  operon_relocate_task: () => both([operonPlan("open001", { targetPath: DENIED })], []),
  operon_set_relationships: () => both([operonPlan("open001", { relationships: { parentTask: "hide001" } })], []),
  operon_update_recurrence: () => both([operonPlan("hide001", { scope: "this-task", changes: { repeat: "every day" } })], []),
  operon_convert_task: () => both([operonPlan("hide001", { target: "inline", targetPath: OPEN })], []),
  external_runtime_status: () => both([], [{}]),
  external_roots_list: () => both([], [{}]),
  external_list: () => both([{ rootId: "secret" }], [{ rootId: "coffre", depth: 5 }]),
  external_stat: () => both([{ rootId: "coffre", relativePath: DENIED }], []),
  external_read: () => both([{ rootId: "coffre", relativePath: DENIED }, { rootId: "secret", relativePath: "Zorglub.md" }], [{ rootId: "coffre", relativePath: OPEN }]),
  external_handoff: () => both([{ rootId: "coffre", relativePath: DENIED }], []),
  external_references_scan: () => both([{ rootId: "coffre", relativePath: DENIED }], [{ rootId: "coffre", relativePath: OPEN }]),
  external_move_plan: () => both([{ rootId: "coffre", sourceRelativePath: DENIED, targetRelativePath: "Notes/Sortie.md", idempotencyKey: key() }], []),
};
// Every other lifecycle call takes a plan reference; the suite replays the plans sealed before the setting existed.
for (const family of ["asset_import", "bases_config_patch", "bases_create", "bases_formula_patch", "bases_rows_patch", "obsidian_canvas_create", "obsidian_canvas_patch",
  "obsidian_frontmatter_patch", "obsidian_note_create", "obsidian_note_delete", "obsidian_note_move", "obsidian_note_replace", "obsidian_text_patch"])
  PROBES[`${family}_status`] = PROBES[`${family}_apply`] = PROBES[`${family}_recover`] = "sealed-plan";
PROBES.asset_import_plan = "headless-asset";
// Undo works on what this server wrote before: scripts/test-undo.mjs, sections "closed-…", writes, closes the folder, then asks.
PROBES.obsidian_undo_plan = PROBES.obsidian_undo_apply = "undo-suite";
for (const name of ["external_move_status", "external_move_apply", "external_move_rollback"]) PROBES[name] = "sealed-plan";
