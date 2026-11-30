const { createHash } = require("node:crypto");
const { Plugin, BasesView, MarkdownRenderer, Component, apiVersion, getAllTags, NumberValue, BooleanValue, StringValue, NullValue, ListValue, ObjectValue } = require("obsidian");

const viewType = "native-oracle-rows";
const viewQuietMs = 250;
const viewDeadlineMs = 2_000;
const sort = (items) => [...items].sort();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function observeValue(value) {
  if (value == null || value instanceof NullValue) return null;
  if (value instanceof NumberValue) return Number(value.toString());
  if (value instanceof BooleanValue) return value.isTruthy();
  if (value instanceof ListValue) return Array.from({ length: value.length() }, (_, i) => observeValue(value.get(i)));
  if (value instanceof ObjectValue) return JSON.parse(value.toString());
  if (value instanceof StringValue) return value.toString();
  if (value.date instanceof Date) return { date: value.date.toISOString() };
  const text = value.toString();
  if (text.startsWith("Error: ")) return { error: text.slice("Error: ".length) };
  return { nativeValue: text };
}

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
    const oracle = this;
    const views = this.views;
    return {
      name: "Native oracle rows",
      icon: "list",
      factory: (controller, container) => new class extends BasesView {
        type = viewType;
        onDataUpdated() {
          const entries = this.data.data;
          const rows = entries.map((entry) => entry.file.path);
          const columns = oracle.columns;
          const values = columns && entries.map((entry) => ({
            path: entry.file.path,
            values: Object.fromEntries(columns.map((column) => [column, observeValue(entry.getValue(column))])),
          }));
          views.set(this, {
            container, values,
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
      metadata.resolvedLinks["Probe.md"]?.["Ready.md"] === 1 &&
      markdown.every((file) => metadata.getFileCache(file) &&
        hasResolution(metadata.resolvedLinks, file.path) && hasResolution(metadata.unresolvedLinks, file.path));
  }

  async capture() {
    const { vault, metadataCache: metadata } = this.app;
    const specification = JSON.parse(await vault.adapter.read(vault.configDir + "/native-oracle-input.json"));
    await this.waitForMetadata();

    const clock = specification.observeClock ? new Date().toISOString() : undefined;
    const bases = [];
    for (const specificationEntry of specification.bases) {
      bases.push({ ...specificationEntry, ...await this.readBase(specificationEntry.path, specificationEntry.columns, specificationEntry.ordered, specificationEntry.host) });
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
      }];
    }));
    const rename = specification.rename && await this.renameProbe(specification.rename);
    await this.write({
      ...(rename && { rename }),
      ...(clock && { clock }),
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

  async renameProbe({ from, to, dependent }) {
    const { vault, fileManager } = this.app;
    const source = vault.getFileByPath(from);
    const note = vault.getFileByPath(dependent);
    if (!source || !note || vault.getFileByPath(to) || vault.getConfig("alwaysUpdateLinks") !== true) {
      throw Object.assign(new Error("Unexpected rename fixture"), { captureReason: "rename-fixture-invalid" });
    }
    const before = await vault.read(note);
    await fileManager.renameFile(source, to);
    await this.waitForMetadata();
    if (vault.getFileByPath(from) || !vault.getFileByPath(to)) {
      throw Object.assign(new Error("Desktop did not rename the target"), { captureReason: "rename-not-observed" });
    }
    return { from, to, dependent, before, after: await vault.read(note) };
  }

  async readBase(path, columns, ordered, host) {
    if (!this.registered) return { status: "unavailable", reason: "view-registration-unavailable" };
    const file = this.app.vault.getFileByPath(host ?? path);
    if (!file) return { status: "unavailable", reason: "base-file-not-in-vault" };
    const leaf = this.app.workspace.getLeaf("tab");
    this.views.clear();
    this.columns = columns;
    const component = host ? new Component() : undefined;
    try {
      if (component) {
        component.load();
        await MarkdownRenderer.render(this.app, await this.app.vault.read(file),
          leaf.view.containerEl, file.path, component);
      } else {
        await leaf.openFile(file);
      }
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
            return { status: "observed", paths: rows.paths, ...(columns && {
              rows: ordered ? rows.values : rows.values.toSorted((a, b) => a.path < b.path ? -1 : 1),
            }) };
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
      component?.unload();
      leaf.detach();
    }
  }
};
