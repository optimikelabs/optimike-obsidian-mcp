import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { config } from "../../../config/index.js";
import {
  readSaveJournalAlerts,
  SAVE_JOURNAL_ALERTS_DEFAULT_LIMIT,
  SAVE_JOURNAL_ALERTS_MAX_LIMIT,
  SaveJournalAlertsError,
} from "../../../services/saveJournalAlerts.js";
import { lastServerReconciliation, serverJournalDirectory } from "../../../services/operations/publicationJournalTrial.js";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";

const InputSchema = z
  .object({
    state: z
      .enum(["open", "closed", "all"])
      .default("open")
      .describe("open: alerts no person handled yet; closed: handled alerts, kept as history with their resolution; all: both."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SAVE_JOURNAL_ALERTS_MAX_LIMIT)
      .default(SAVE_JOURNAL_ALERTS_DEFAULT_LIMIT)
      .describe("Maximum number of alerts on this page, both lists together."),
    cursor: z
      .string()
      // RE2-based clients cannot compile a counted repetition above 1000.
      .regex(/^[A-Za-z0-9_-]+$/u)
      .refine((cursor) => cursor.length <= 2048, "Cursor must be at most 2048 characters.")
      .optional()
      .describe("Opaque cursor returned by the previous page, for the same state and the same journal."),
    alertId: z
      .string()
      .regex(/^(?:publication:[A-Za-z0-9._:-]{1,200}|loss:-?[0-9]{1,20}:-?[0-9]{1,20})$/u)
      .optional()
      .describe("One alert, as alertId gives it (publication:<planId> or loss:<seq>:<triggerSeq>), open or closed."),
    includeBytes: z
      .boolean()
      .default(false)
      .describe("With alertId: also give back the bytes the journal keeps for that alert, with their SHA-256 recomputed. Nothing is written."),
  })
  .strict();

// Without OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR the catalogue stays byte for byte as before (its last sentence
// then names a setting that is not active).
const DESCRIPTION = "Lists the alerts of the save journal (Obsidian Desktop extension optimike-save-journal) in two separate lists: losses (a saved version that disappeared) and publicationsToVerify (an agent publication no server confirmed; an uncertainty, never counted as a loss). Each publication to verify gives its plan, state (prepared, observed, diverged, abandoned with its date), reason, the SHA-256 and size of the kept copy, and obsidian_note_create_status on its plan; with alertId and includeBytes, one alert's kept bytes come back with their SHA-256 recomputed. Read-only: nothing is repaired, acknowledged, handled or confirmed, and restoring into the vault stays a governed write. The server reads the journal only when it runs on the same machine as the Obsidian Desktop that keeps it (MCP_SAVE_JOURNAL_DIR). ";
const RECONCILED_AT_EVENTS = "With OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR, the server records what the paths of its creations hold now in that journal (read when MCP_SAVE_JOURNAL_DIR is absent) at its startup and at each obsidian_note_create_plan and obsidian_note_create_apply, never during this read: a creation replaced or removed after committed, for example by Sync, appears as a loss naming its plan at the latest after the next of these events. serverReconciliation gives when and by which event this server last did it (null: not since it started); an empty list means nothing was found then, not that the vault was checked now.";
const UNCHANGED_WITHOUT_A1 = "With OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR, each read first records what the paths of this server's creations hold now in that journal (read when MCP_SAVE_JOURNAL_DIR is absent), so a creation replaced or removed after committed, for example by Sync, appears as a loss naming its plan.";

/** Registered only when MCP_SAVE_JOURNAL_DIR names the journal folder, or when
 * OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR keeps this server's creations in one (read when the first is absent). */
export function registerSaveJournalAlertsTool(server: McpServer): void {
  const directory = config.saveJournalDirectory;
  if (!directory && !config.headlessCreateSaveJournalDirectory) return;
  server.registerTool(
    "obsidian_save_journal_alerts",
    {
      description: DESCRIPTION + (config.headlessCreateSaveJournalDirectory ? RECONCILED_AT_EVENTS : UNCHANGED_WITHOUT_A1),
      inputSchema: mcpSchema(InputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.infer<typeof InputSchema>) => {
      try {
        // A pure read: the reconciliation of this server's creations runs at startup, plan and apply, never here.
        let folder = directory;
        if (!folder) {
          try { folder = serverJournalDirectory(); } catch {
            throw new SaveJournalAlertsError("save_journal_unreadable", "The save journal of this server's creations could not be located.");
          }
        }
        const body = readSaveJournalAlerts({
          directory: folder,
          readerModule: config.saveJournalReaderModule,
          vaultPath: config.obsidianVaultPath || undefined,
        }, params);
        if (config.headlessCreateSaveJournalDirectory) body.serverReconciliation = { last: lastServerReconciliation() ?? null,
          bound: "A loss after committed is recorded at the latest at this server's next startup, obsidian_note_create_plan or obsidian_note_create_apply; this read records nothing." };
        return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }], isError: false };
      } catch (error) {
        if (!(error instanceof SaveJournalAlertsError)) throw error;
        return {
          content: [{ type: "text", text: JSON.stringify({ journal: { available: false },
            error: { code: error.code, message: error.message } }, null, 2) }],
          isError: true,
        };
      }
    },
  );
}
