const { createHash } = require("node:crypto");
const { Plugin, BasesView, apiVersion, getAllTags, parseYaml } = require("obsidian");

const viewType = "native-oracle-rows";
const viewQuietMs = 250;
const viewDeadlineMs = 2_000;
const retryableViewReasons = new Set([
  "view-did-not-settle", "desktop-view-error", "view-emitted-no-data", "base-open-failed",
]);
const sort = (items) => [...items].sort();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = class NativeOracle extends Plugin {
  onload() {
    this.views = new Map();
    try {
      this.registered = typeof BasesView === "function" && typeof this.registerBasesView === "function" &&
        this.registerBasesView(viewType, this.viewSpec());
    } catch {
      this.registered = false;
    }
    this.app.workspace.onLayoutReady(() => {
      void this.capture().catch((error) => this.write({
        status: "capture-failed", obsidianVersion: apiVersion, reason: error.captureReason ?? "plugin-error",
      }));
    });
  }

  viewSpec() {
    const views = this.views;
    return {
      name: "Native oracle rows",
      icon: "list",
      factory: (controller, container) => new class extends BasesView {
        type = viewType;
        onDataUpdated() {
          const rows = this.data.data.map((entry) => entry.file.path);
          views.set(this, {
            container,
            paths: rows.every((path) => typeof path === "string") ? sort(rows) : undefined,
            updatedAt: performance.now(),
          });
        }
        onunload() {
          views.delete(this);
        }
      }(controller),
    };
  }

  write(result) {
    return this.app.vault.adapter.write(this.app.vault.configDir + "/native-oracle-capture.json", JSON.stringify(result));
  }

  async waitForMetadata() {
    const { vault, metadataCache } = this.app;
    // The plugin may be enabled after the initial resolved event. Check the
    // pinned build's current work state, then require both maps for every note.
    if (typeof metadataCache.isCacheClean !== "function" ||
        !Number.isSafeInteger(metadataCache.inProgressTaskCount) ||
        !Number.isSafeInteger(metadataCache.linkResolverQueue?.items?.length)) {
      throw Object.assign(new Error("Metadata readiness API is unavailable"), { captureReason: "metadata-readiness-unavailable" });
    }
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      if (this.metadataIsReady(vault.getMarkdownFiles())) return;
      await delay(50);
    }
    throw Object.assign(new Error("Metadata work did not finish"), { captureReason: "metadata-not-settled" });
  }

  metadataIsReady(markdown) {
    const { metadataCache: metadata } = this.app;
    const hasResolution = (map, path) => Object.hasOwn(map, path) && map[path] &&
      typeof map[path] === "object" && !Array.isArray(map[path]);
    return metadata.isCacheClean() && metadata.inProgressTaskCount === 0 &&
      metadata.linkResolverQueue.items.length === 0 &&
      metadata.resolvedLinks[this.probe.source]?.[this.probe.target] === 1 &&
      markdown.every((file) => metadata.getFileCache(file) &&
        hasResolution(metadata.resolvedLinks, file.path) && hasResolution(metadata.unresolvedLinks, file.path));
  }

  async capture() {
    const { vault, metadataCache: metadata } = this.app;
    const specification = JSON.parse(await vault.adapter.read(vault.configDir + "/native-oracle-input.json"));
    this.probe = specification.probe ?? { source: "Probe.md", target: "Ready.md" };
    await this.waitForMetadata();

    if (specification.corpus === "bases-bridge-query") {
      await this.captureBridgeQueries(specification);
      return;
    }
    if (specification.nativeQueries) {
      await this.captureNativeQueries(specification);
      return;
    }

    const bases = [];
    for (const specificationEntry of specification.bases) {
      const { path, view } = specificationEntry;
      const observed = specification.probe ? await this.readSnapshotBase(path, view) : await this.readBase(path);
      bases.push({ ...specificationEntry, ...observed });
    }
    await this.waitForMetadata();
    const files = sort(vault.getFiles().map((file) => file.path));
    const markdown = vault.getMarkdownFiles().sort((a, b) => a.path < b.path ? -1 : 1);
    const contents = await Promise.all(markdown.map((file) => vault.read(file)));
    if (!this.metadataIsReady(markdown)) {
      throw Object.assign(new Error("Metadata changed during capture"), { captureReason: "metadata-changed-during-capture" });
    }
    const notes = Object.fromEntries(markdown.map((file, index) => {
      const cached = metadata.getFileCache(file);
      const content = contents[index];
      return [file.path, {
        contentSha256: createHash("sha256").update(content, "utf8").digest("hex"),
        frontmatter: cached.frontmatter ?? {},
        tags: sort(new Set((getAllTags(cached) ?? []).map((tag) => tag.replace(/^#/u, "")))),
        links: cached.links ?? [],
        embeds: cached.embeds ?? [],
        frontmatterLinks: cached.frontmatterLinks ?? [],
        resolved: metadata.resolvedLinks[file.path],
        unresolved: metadata.unresolvedLinks[file.path],
        ...(specification.probe && { tasks: (cached.listItems ?? [])
          .filter(({ task }) => typeof task === "string")
          .map(({ task, position }) => ({ task, line: position.start.line })) }),
      }];
    }));
    const rename = specification.rename && await this.renameProbe(specification.rename);
    await this.write({
      ...(rename && { rename }),
      schemaVersion: 2,
      status: "captured",
      obsidianVersion: apiVersion,
      corpus: specification.corpus,
      basesApi: this.registered ? "Plugin.registerBasesView/BasesView.data.data" : "registration-unavailable",
      files,
      notes,
      bases,
    });
  }

  async captureBridgeQueries({ corpus, nativeQueries }) {
    const id = "obsidian-bases-bridge";
    const plugins = this.app.plugins;
    if (!plugins.getPlugin(id)) await plugins.enablePlugin(id);
    const bridge = plugins.getPlugin(id);
    if (typeof bridge?.handleBaseQuery !== "function") throw new Error("Missing Bridge query route");

    const observations = [];
    for (const { id, path, request } of nativeQueries) {
      const response = {
        statusCode: 200, headersSent: false, writableEnded: false,
        status(code) { this.statusCode = code; return this; },
        json(payload) {
          this.payload = payload;
          this.headersSent = this.writableEnded = true;
          return this;
        },
      };
      // The same handler as the live POST route, with no REST listener.
      await bridge.handleBaseQuery({ params: { id: encodeURIComponent(path) }, body: request }, response, false);
      const { total, page, evaluate, rows, warnings } = response.payload;
      observations.push({ id, status: response.statusCode, total, page, evaluate, rows, warnings });
    }
    await this.write({
      schemaVersion: 2, status: "captured", obsidianVersion: apiVersion, corpus,
      basesApi: "Bridge.handleBaseQuery", bridgeVersion: bridge.manifest.version,
      locale: Intl.Collator().resolvedOptions().locale, notes: {}, bases: [], nativeQueries: observations,
    });
  }

  async captureNativeQueries({ corpus, nativeQueries }) {
    const handler = this.app.cli?.handlers?.get("base:query")?.handler;
    if (typeof handler !== "function") {
      throw Object.assign(new Error("Native base:query unavailable"), { captureReason: "base-query-unavailable" });
    }
    const observations = [];
    for (const { id, path, view } of nativeQueries) {
      let output;
      try {
        output = await handler({ path, view, format: "json" });
      } catch (error) {
        observations.push({ id, error: String(error.message ?? error) });
        continue;
      }
      const rows = JSON.parse(String(output));
      if (!Array.isArray(rows) || rows.some(row => typeof row?.path !== "string")) {
        throw new Error("Unexpected native base:query result: " + id);
      }
      observations.push({ id, rows });
    }
    const metadata = this.app.metadataCache;
    const paths = new Set(observations.flatMap(observation => observation.rows?.map(row => row.path) ?? []));
    const notes = Object.fromEntries(sort(paths).map(path => {
      const file = this.app.vault.getFileByPath(path);
      if (!file) throw new Error("Missing file returned by base:query: " + path);
      return [path, { name: file.basename, frontmatter: metadata.getFileCache(file)?.frontmatter ?? {} }];
    }));
    await this.write({
      schemaVersion: 2, status: "captured", obsidianVersion: apiVersion, corpus,
      basesApi: "base:query", locale: Intl.Collator().resolvedOptions().locale,
      notes, bases: [], nativeQueries: observations,
    });
  }

  async renameProbe({ from, to, dependent, dependents }) {
    const { vault, fileManager } = this.app;
    const source = vault.getFileByPath(from);
    const notes = (dependents ?? [dependent]).map((path) => vault.getFileByPath(path));
    if (!source || notes.some((note) => !note) || vault.getFileByPath(to) || vault.getConfig("alwaysUpdateLinks") !== true) {
      throw Object.assign(new Error("Unexpected rename fixture"), { captureReason: "rename-fixture-invalid" });
    }
    const before = await Promise.all(notes.map((note) => vault.read(note)));
    await fileManager.renameFile(source, to);
    await this.waitForMetadata();
    if (vault.getFileByPath(from) || !vault.getFileByPath(to)) {
      throw Object.assign(new Error("Desktop did not rename the target"), { captureReason: "rename-not-observed" });
    }
    const after = await Promise.all(notes.map((note) => vault.read(note)));
    return dependents
      ? { from, to, notes: Object.fromEntries(dependents.map((path, index) => [path, { before: before[index], after: after[index] }])) }
      : { from, to, dependent, before: before[0], after: after[0] };
  }

  async readSnapshotBase(path, view) {
    const first = await this.readBase(path, view);
    if (first.status !== "unavailable" || !retryableViewReasons.has(first.reason)) return first;
    return { ...await this.readBase(path, view), attempts: 2, firstReason: first.reason };
  }

  async readBase(path, expectedFirstView) {
    if (!this.registered) return { status: "unavailable", reason: "view-registration-unavailable" };
    const file = this.app.vault.getFileByPath(path);
    if (!file) return { status: "unavailable", reason: "base-file-not-in-vault" };
    if (expectedFirstView) {
      const { views } = parseYaml(await this.app.vault.read(file)) ?? {};
      if (views?.[0]?.name !== expectedFirstView || views[0].type !== viewType) {
        return { status: "unavailable", reason: "snapshot-view-not-first-table" };
      }
    }
    const leaf = this.app.workspace.getLeaf("tab");
    this.views.clear();
    try {
      await leaf.openFile(file);
      const deadline = performance.now() + viewDeadlineMs;
      let updated = false;
      while (performance.now() < deadline) {
        let rows;
        for (const candidate of this.views.values()) {
          if (leaf.view.containerEl.contains(candidate.container) && (!rows || candidate.updatedAt >= rows.updatedAt)) {
            rows = candidate;
          }
        }
        if (rows) {
          updated = true;
          if (rows.paths && performance.now() - rows.updatedAt >= viewQuietMs) {
            return { status: "observed", paths: rows.paths };
          }
        }
        await delay(25);
      }
      if (updated) return { status: "unavailable", reason: "view-did-not-settle" };
      const message = leaf.view.containerEl.innerText;
      if (/(?:error|invalid|failed)/iu.test(message)) {
        return { status: "unavailable", reason: "desktop-view-error", message: message.trim().slice(0, 500) };
      }
      return { status: "unavailable", reason: "view-emitted-no-data" };
    } catch {
      return { status: "unavailable", reason: "base-open-failed" };
    } finally {
      leaf.detach();
    }
  }
};
