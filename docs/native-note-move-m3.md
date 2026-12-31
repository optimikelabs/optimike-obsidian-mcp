# M3 — governed native Markdown move

## Contract and scope

This candidate moves existing Markdown notes, one at a time or [several behind one plan](#several-notes-behind-one-plan), through Obsidian `FileManager.renameFile`, never by rewriting wikilinks or renaming a folder at the filesystem layer. A durable MCP plan seals exact source/destination paths, the backend/vault binding, the source content hash, the native update-links preference and a bounded observed neighborhood. It revalidates before dispatch. Missing destination folders are listed in the plan (`foldersToCreate`) and created by the move itself; those left empty by a failed move are removed. Case-only renames are refused. The destination is a new name and must satisfy the shared [note name rules](note-name-rules.md) (refused with a closed `note_name_*` reason, a fixed hint and a `suggestedPath`; a sibling that differs only by case or Unicode form is refused too). The source and its neighborhood may keep a legacy name, so moving such a note to a valid name is the repair path.

The public family is `obsidian_note_move_plan`, `obsidian_note_move_apply`, `obsidian_note_move_status`. There is deliberately no recover endpoint; a finished move can be reverted with [undo](undo.md). Other governed families retain their existing lifecycle. Standard/authoring/full expose the complete three-tool family in live/hybrid-live; tasks and headless/degraded modes do not expose it.

The independent `allowNativeMoves` Bridge setting defaults to false. MCP plan/apply also require `MCP_WRITE_MODE=full`. Enabling the existing Note or Canvas CAS grants does not enable moves. The Atomic Write Bridge candidate version is 0.7.0.

## Proof boundary

The source plus at most 16 incoming files are sealed. A Canvas that shows or cites the note counts among them: Obsidian updates its cards about half a second after the rename returns, so the Bridge answers only once the cards on disk name the new path (5 s at most; past that, the postflight reports the difference). Obsidian loses a card added less than two seconds before a rename, and leaves the old link in a note being typed in. A citing file with unsaved changes, or a Canvas a person is looking at, therefore refuses the move before any write (`move_note_being_edited`, with the file in `blockingPath`). Any other citing file refuses it with `move_citing_file_unsupported`. A `.base` file is not a citing file for Obsidian: a path written in one of its filters is never updated. Each observed note has at most 200 outgoing references, unresolved aggregates and backlink entries, and the whole plan is limited to 256 KiB. Missing or truncated source metadata cannot prove a complete neighborhood and is refused. Link semantics use the same public MetadataCache projection as M2. The public API provides no per-note cache timestamp; this is an observed neighborhood, not a claim of globally fresh graph state.

Update-links ON projects the same resolved targets and anchor validity under the source-to-destination path substitution. OFF is admitted only for a source with an empty observed neighborhood; a linked note is refused. Changed preference, content, observed neighbors, occupied destination, backend identity or revoked grant requires a new plan. The preference accessor is an explicitly feature-detected Obsidian compatibility seam (`vault.getConfig("alwaysUpdateLinks")`), not a public typed API. A missing or non-boolean result fails closed rather than assuming ON.

Native completion and `graph_postflight` are different facts. A returned rename acknowledgement can establish `outcome: committed` while the graph remains pending. Status waits for a MetadataCache resolution event beyond the dispatch barrier, then requires two equal neighborhood observations separated by at least 100 ms without another resolution event. A mismatch becomes failed after the observation grace period; missing proof becomes indeterminate. These results certify only `sealed_neighborhood_only`, never the whole vault graph.

## Several notes behind one plan

`obsidian_note_move_plan` takes either `sourcePath` and `destinationPath`, or `moves`: 2 to 25 lines of the same two paths. Everything is checked first. If one line is at fault, nothing is planned and `items` lists every such line with its reason: the refusals of a single move, plus `move_batch_duplicate` (same source or same destination twice) and `move_batch_cycle` (notes that exchange their paths). A chain such as A to B and B to C is accepted, and executed in the order that frees each destination first.

A batch is not a transaction. `obsidian_note_move_apply` moves note by note, each through its own sealed move, waits for the links of one before starting the next, and stops at the first refusal. Its answer gives the state of each step: `done`, `refused` with its reason, `uncertain`, or `pending`. The same call, with the same `planRef` and key, continues from there and never moves a note twice. It also continues a batch that ran for more than 20 seconds (`state: in_progress`) or that a closed Obsidian or a stopped server interrupted; a stopped server keeps its batch for up to 30 seconds. A move refused only because a date plugin or an editor wrote at that moment is tried again up to three times.

What was done can be [undone](undo.md) with `obsidian_undo_plan`, using the `planRef` of the batch or of one of its steps. Notes come back to the byte. A Canvas gets its paths back but Obsidian writes it again in its own layout, so it is listed in `linksRepairedOnly` when it is not identical. Folders created by the batch stay, and are listed in a warning. A batch taken back cannot be continued.

## Durability, concurrency and uncertain effects

The adapter reuses the existing process-owned SQLite journal, execution leases and attempt fencing. It does not call the note-replacement CAS adapter and does not expose the private projection as a direct replacement plan. The legacy journal envelope stores the source hash in both before/after slots; the after slot is not a post-rename content claim. Native and graph proofs live in the typed move projection/observation.

The Bridge serializes its own native moves and keeps at most 128 acknowledgements within an 8 MiB budget. Those acknowledgements are process-local. A lost MCP reply can reconcile through status while the Bridge acknowledgement survives. A Bridge restart without a durable MCP acknowledgement remains outcome_unknown; matching file contents alone are not proof that this attempt moved them. A durable committed outcome survives MCP restart, but current graph verification can become indeterminate. Neither status nor duplicate apply dispatches another rename.

Receipts indicate `nextAction: none` for stable terminal outcomes and `status` for an uncertain outcome that may still be reconciled from a surviving acknowledgement.

There is no OS-wide directory lock, source-content atomic CAS, multi-file transaction or distributed rollback. Physical guards reject observed symlinks/junctions, hardlinked source files and root changes, but do not claim to exclude arbitrary concurrent external filesystem actors. A native error after dispatch can therefore remain uncertain. Do not create a new operation merely to force a retry. Inspect the exact source/destination and journal in the isolated pilot.

## Tests and remaining qualification

Hermetic tests cover native completion vs graph postflight, collisions, stale source/neighbors, preference/grant/binding changes, OFF behavior, missing preference, same-key and competing execution, lost responses before/after dispatch, process restart, homonyms, unresolved-to-resolved drift, stable semantic digests and strict paths. Separate real in-memory MCP tests exercise the SDK transport, annotations, full-family profile exposure, readonly policy, domain fences and a status-only cockpit action for uncertain moves.

Run `npm run test:native-note-move`, `npm run test:note-move-batch`, the Atomic Write Bridge check/build, registry/profile/catalog/docs contracts, and the existing cross-platform runtime regressions. CI/independent review must be checked on the exact candidate. Passing mocks do not qualify Obsidian Desktop.

Pilot2 GQM26 remains required before merge: real ON/OFF and preference-change cases, relative Markdown/aliases/embeds/frontmatter links, homonyms, collisions/concurrent editor changes, lost replies, delayed graph updates and open-editor behavior. The last item remains NOT_QUALIFIED until a real test demonstrates it. Never test destructive moves on real ÉLYSIA notes.

## Résumé opérateur

Autoriser séparément les déplacements dans le Bridge et sélectionner le mode d’écriture full. Planifier une note, ou jusqu’à 25 avec `moves`, relire le résultat et les chemins affectés, puis appliquer ce plan exact. Un déplacement terminé ne signifie pas que le graphe est vérifié. Un lot avance note par note et s’arrête au premier refus : le même appel le termine, `obsidian_undo_plan` le défait. Les dossiers absents sont créés. Une note posée dans un Canvas se déplace, et ses cartes sont mises à jour. En cas de réponse perdue, appeler status ; ne pas relancer un rename avec une nouvelle clé. La validation locale Pilot2 et la promotion séquentielle restent obligatoires.
