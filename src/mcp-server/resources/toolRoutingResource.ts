import type { McpServer } from "@modelcontextprotocol/server";
import "../../config/toolProfileCli.js";
import { installToolProfileRegistrationGate, restrictedToolNames } from "../toolProfileRuntime.js";

export const TOOL_ROUTING_RESOURCE_URI =
  "optimike://guides/tool-routing" as const;

export const TOOL_ROUTING_RESOURCE_TEXT = `# Optimike MCP tool routing

Use the narrowest tool that owns the required guarantee. Tool availability is
runtime- and profile-dependent; never infer that an absent tool can be emulated safely.

## Canonical priorities

- Read, list and exact text search: use the dedicated read/search tools.
- Frontmatter key reads: use \`obsidian_get_frontmatter\` where available.
  It reads through Desktop or the optional direct Markdown reader and accepts only a path and a key.
- Semantic search: use \`smart_semantic_search\`. It is the only registered
  semantic-search tool in 3.0.
- Operon-managed tasks: use \`operon_list_tasks\` or \`operon_query_tasks\`. Use
  \`list_all_tasks\` and \`query_tasks\` only for legacy Obsidian Tasks-compatible
  Markdown inspection.
- Complete replacement of an existing Markdown note in live/hybrid mode: prefer
  \`obsidian_note_replace_plan\`, then apply the sealed plan. After a lost response,
  call status before recover; never issue a new blind mutation.
- Deterministic append/prepend/literal replacement in the Markdown body: prefer
  \`obsidian_text_patch_plan\`, then its matching apply/status/recover tools. It
  compiles to the same durable note CAS and refuses frontmatter and ambiguous
  targets. Its \`complete_task\` operation ticks an ordinary checkbox (Tasks
  plugin included); an Operon task goes through \`operon_transition_task\`. Use \`obsidian_update_note\` or \`obsidian_search_replace\`
  only for an intentional direct compatibility/create path when the governed
  family is unavailable; they have no durable receipt.
- Top-level frontmatter set/delete in live/hybrid mode: prefer
  \`obsidian_frontmatter_patch_plan\`. \`obsidian_manage_frontmatter\` remains
  an explicit full-profile compatibility path or a bounded non-live fallback.
  A governed conflict or uncertain effect never authorizes a direct write.
- Base filters, property settings, summaries or views: prefer
  \`bases_config_patch_plan\`.
- Named Base formula set/delete: prefer \`bases_formula_patch_plan\`.
  \`bases_upsert_config\` is a whole-config compatibility path and must not bypass
  the governed formula contract.
- Base formula health or available functions: \`bases_check\` and
  \`bases_functions\` ask Obsidian's own engine (live only).
  \`obsidian_validate_format\` checks Base structure, not formula evaluation.
- Existing JSON Canvas graph mutation in live/hybrid mode: prefer
  \`obsidian_canvas_patch_plan\`, then its matching apply/status/recover tools.
  \`obsidian_manage_canvas\` is a direct headless-filesystem helper without a
  durable receipt and must not emulate the governed CAS path.
- Direct append/prepend/search-replace/tag tools do not provide a durable
  plan/status/recovery receipt. Use them only when that narrower direct contract
  is intentional and allowed by the active runtime policy.
- Headless filesystem mutations are bounded fallback operations for copied or
  dedicated vaults. They do not claim Obsidian Desktop or plugin semantics.

The \`operational\` profile retains complete workflows, Operon, external roots
and distinct direct capabilities. It hides redundant direct note/frontmatter
mutations when their governed lifecycles are complete, and reserves historical
whole-Base replacement and the always-refusing
\`external_move_apply\`/\`external_move_rollback\` for \`full\`; the
\`external_move_plan\`/\`external_move_status\` pair it keeps is diagnostic only.
Use a governed frontmatter patch for tags in YAML; the retained direct tag
helper has a separate composite/inline contract.
The \`full\` profile remains explicit compatibility, not a recovery bypass.

## Governed sequence

1. Call the domain-specific \`*_plan\` tool once with a caller-owned idempotency key.
2. Inspect the returned receipt and retain its opaque \`planRef\`.
3. Call the matching \`*_apply\` tool with the same key.
4. After timeout or transport loss, call \`*_status\` first.
5. Call \`*_recover\` only when the receipt authorizes recovery of that exact plan.

If the client no longer has the opaque plan reference, call
\`obsidian_list_pending_operations\`. It is a read-only inventory of the current
live runtime's pending governed Obsidian journals; follow its domain family and
closed next action. It never applies or recovers an operation.

There is intentionally no generic public \`operation_*\` surface.
`;

const HEADLESS_PUBLICATION_GUIDANCE = `
## Headless Markdown publication

A receipt with \`applyAllowed: true\` can continue with steps 3 and 4. After
an interrupted publication, status reads the journal and the note without
writing. It settles a note creation. A note replacement, text patch or
frontmatter patch is settled by the recover tool of its own family
(\`obsidian_note_replace_recover\`, \`obsidian_text_patch_recover\` or
\`obsidian_frontmatter_patch_recover\`) with the same \`planRef\` and
\`idempotencyKey\`, without writing the note again; each is listed only while
its family is enabled for application. A \`refusal\` names the reason.
With \`mutationMayHaveApplied: true\`, read the note before planning again.
`;

const HEADLESS_PLANNING_GUIDANCE = `
## Headless Markdown plans

The enabled headless Markdown families stop after step 2. Keep the reference
and use the matching status tool to inspect it. A receipt with
\`applyAllowed: false\` never authorizes a direct write.
`;

export function registerToolRoutingResource(server: McpServer, planningOnlyFamilies?: readonly string[],
  publishingFamilies: readonly string[] = [], publicationSession = publishingFamilies.length > 0): void {
  // server.ts calls this bootstrap point before registering any MCP tools.
  // Install the selected profile first so hidden tools never reach tools/list.
  installToolProfileRegistrationGate(server, undefined, planningOnlyFamilies, publishingFamilies, publicationSession);

  server.registerResource(
    "optimike-tool-routing",
    TOOL_ROUTING_RESOURCE_URI,
    {
      title: "Optimike MCP tool routing",
      description:
        "Canonical precedence between direct, compatibility and governed Optimike MCP tools.",
      mimeType: "text/markdown",
    },
    async () => {
      const visible = restrictedToolNames(server);
      const text = visible
        ? [
            "# Optimike MCP tool routing",
            "",
            "Use the narrowest exposed tool that owns the required guarantee. Follow the tool's input and result contract.",
            "",
            ...[...visible].sort().map((name) => "- " + name),
          ].join("\n") + "\n"
        : TOOL_ROUTING_RESOURCE_TEXT + (planningOnlyFamilies?.length ? HEADLESS_PLANNING_GUIDANCE : "")
          + (publishingFamilies.length ? HEADLESS_PUBLICATION_GUIDANCE : "");
      return {
        contents: [{ uri: TOOL_ROUTING_RESOURCE_URI, mimeType: "text/markdown", text }],
      };
    },
  );
}
