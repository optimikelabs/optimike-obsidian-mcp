const { Plugin, BasesView, apiVersion, getAllTags } = require("obsidian");

const viewType = "native-oracle-rows";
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
      void this.capture().catch(() => this.write({ status: "capture-failed", obsidianVersion: apiVersion }));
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
          if (rows.some((path) => typeof path !== "string")) return;
          views.set(this, { container, paths: sort(rows) });
        }
        onunload() {
          views.delete(this);
        }
      }(controller),
    };
  }

  write(result) {
    return this.app.vault.adapter.write(".obsidian/native-oracle-capture.json", JSON.stringify(result));
  }

  async capture() {
    const { app } = this;
    const specification = JSON.parse(await app.vault.adapter.read(".obsidian/native-oracle-input.json"));
    const markdown = app.vault.getMarkdownFiles();
    const metadata = app.metadataCache;
    // A dedicated synthetic link acts as a positive readiness witness.
    const deadline = Date.now() + 15_000;
    while (!metadata.resolvedLinks["Probe.md"]?.["Ready.md"] || markdown.some((file) => !metadata.getFileCache(file))) {
      if (Date.now() >= deadline) throw new Error("Metadata cache did not resolve the readiness probe");
      await delay(50);
    }
    const files = sort(app.vault.getFiles().map((file) => file.path));
    const notes = Object.fromEntries(markdown.sort((a, b) => a.path < b.path ? -1 : 1).map((file) => {
      const cached = metadata.getFileCache(file);
      const { position, ...frontmatter } = cached.frontmatter ?? {};
      return [file.path, {
        frontmatter,
        tags: sort(new Set((getAllTags(cached) ?? []).map((tag) => tag.replace(/^#/u, "")))),
        links: cached.links ?? [],
        embeds: cached.embeds ?? [],
        frontmatterLinks: cached.frontmatterLinks ?? [],
        resolved: metadata.resolvedLinks[file.path] ?? {},
        unresolved: metadata.unresolvedLinks[file.path] ?? {},
      }];
    }));

    const bases = [];
    for (const specificationEntry of specification.bases) {
      bases.push({ ...specificationEntry, ...await this.readBase(specificationEntry.path) });
    }
    await this.write({
      schemaVersion: 1,
      status: "captured",
      obsidianVersion: apiVersion,
      corpus: specification.corpus,
      basesApi: this.registered ? "Plugin.registerBasesView/BasesView.data.data" : "registration-unavailable",
      files,
      notes,
      bases,
    });
  }

  async readBase(path) {
    if (!this.registered) return { status: "unavailable", reason: "view-registration-unavailable" };
    const file = this.app.vault.getFileByPath(path);
    if (!file) return { status: "unavailable", reason: "base-file-not-in-vault" };
    const leaf = this.app.workspace.getLeaf("tab");
    this.views.clear();
    try {
      await leaf.openFile(file);
      const deadline = Date.now() + 2500;
      const currentRows = () => [...this.views.values()].find(({ container }) => leaf.view.containerEl.contains(container));
      while (!currentRows() && Date.now() < deadline) await delay(25);
      const rows = currentRows();
      if (rows) return { status: "observed", paths: rows.paths };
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
