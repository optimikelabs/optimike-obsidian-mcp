# R3 qualification campaign

R3 is changing an existing note of the vault without Obsidian, never losing a save silently. This folder plays saves
against the real built server and its real save journal, on synthetic vaults, and has them judged from outside. It covers
the laboratory half of the owner's criterion: 3,000 saves, 0 unrecoverable, 0 disappearance without an alert. The 300
real saves, 30 of them on a phone, are not covered.

Linux only (`renameat2`), Node 22.13 or later, `unshare` with unprivileged user namespaces (for the full disks). No Sync
client, no network, no real vault.

## Launch

```sh
node scripts/r3-qualification-campaign/launch.mjs --commit <full sha> --root <directory on a Linux filesystem> --out <directory>
```

It clones that commit, builds it, calibrates the judge on it, plays the campaign and writes the verdict in one file,
`VERDICT-<commit>.md`. **The same command resumes** after any interruption, where it stopped. Exit code 0 only for `VERT`.
Next to the verdict, `--out` also receives `JUDGED-<commit>.json` (the digest of every judged file) and `history.jsonl`
(every launch, pilots included, and the defects found). Keep the same `--out` from one version to the next: the stop rule
reads that history.

| Option | Default | |
| --- | --- | --- |
| `--tranches` | 10 | Independent tranches: each has its own vault, journal, state and random stream. Fixed once started. |
| `--parallel` | 4 | How many run at once. Free to change at each resume. |
| `--saves` | 3000 | Never less, except with `--pilot`. |
| `--pilot` | | Tries the launcher: any number of saves, no minimum passages, no stop at the first defect, never a qualifying verdict. |
| `--source` | GitHub | Another clone source, for a commit that is not pushed. |
| `--max-minutes` | 150 | Longest run of one launch. Past it, the campaign stops cleanly and is `INCOMPLET`. |
| `--build-only` | | Clone and build, nothing else. |
| `--arbitrated "<who, when, why>"` | | See the stop rule. |

Is another commit, or a built package, the product that was judged?

```sh
node scripts/r3-qualification-campaign/compare.mjs <out>/JUDGED-<commit>.json <built checkout or unpacked package>
```

Stopping it: Ctrl+C or SIGTERM on the launcher; every server it started stops with it.

## The rules, fixed before the campaign

They are in [`rules.mjs`](rules.mjs), which is part of the judge's fingerprint: changing a rule voids the calibration and
every campaign already started.

- **Out of the server's reach.** A save counts as such only if a person wrote it, a person replaced it before any agent
  asked anything about that note, **and** the campaign had announced it before writing it. The server reads a note only
  when an agent asks for it or already wrote it, so it had no occasion to see that version; in a real vault, the Obsidian
  extension keeps it. One is expected per complete round. The report prints the number, and the number expected, right
  under the unrecoverable ones. Any other number is a violation (`reach-mismatch`), and any other lost save is
  unrecoverable.
- **A person's version displaced by an agent's exchange** needs an open alert, stored and listed, that names the note and
  the digest of *that* version. The agent's receipt, or a notice that names only the agent's version, does not count: it is
  a disappearance without an alert.
- **One alert for each exchange.** An alert on one note does not cover another note, even with the same bytes, and an alert
  a person closed does not cover a later exchange on the same note.
- **Changed before the freeze (2026-12-30), not an original rule.** An alert on a displaced version must also name the plan
  whose exchange took it out, and two alerts for one loss are a violation. A missing alert, one too many, one under another
  plan (`misnamed-alert`, `duplicate-alert`) or one on another note makes the verdict `ROUGE`, even with every byte found, in
  every round. Before, the plan was not checked, and a double was only counted apart. A review had shown that the campaign
  would have missed four defects of that family.
- **While the save journal refuses a displaced version**, its plan must stay open and its bytes next to the note
  (`outage-not-held`). Two answers are admitted then: `displaced_version_kept_on_disk` for that plan, and
  `headless_replace_previous_unsettled` for a replacement of another note. Once the journal answers again, a recovery must
  open exactly one alert and the other note must accept replacements: either answer outside the outage is a violation
  (`outage-not-over`).
- **Minimum passages**, on top of the random draw, counted only when really reached: 10 for each of the 11 stop points,
  30 deletions, 30 renames, 3 for each of the 7 full-disk cases, and the cases of displaced versions (`EXCHANGES`). 10
  each: one text displaced on two notes; again on the first one after its alert was closed. 5 each: an empty version
  displaced on two notes, what a save in place leaves between its truncation and its write; the same text displaced again
  by the next plan, which settles the stopped one without any recovery; a stop between the alert and the settlement; the
  save journal refusing the displaced version for a while. A missing one leaves the campaign `INCOMPLET`. A pilot plays
  each of these cases once.
  "Reached" is never deduced from a refusal, a timeout or a missing answer: the process that stops itself leaves a witness
  naming the point (`witness.mjs`), and a write placed just before an exchange must have been consumed there.
- **Unknown outcomes.** One can be accepted, outside the 3,000: `save_journal_publication_pending`, when a person saved
  after the exchange and before its confirmation. The registry must show that race, the exact bytes of both must be found,
  and an open notice must name this plan and this note after a restart. A missing proof is a violation
  (`unproven-unknown`); the same answer without the race, or any other unknown outcome, leaves the campaign `INCOMPLET`.
  `displaced_version_kept_on_disk` is normal during an outage the campaign causes; it must be gone once the campaign ended
  the outage, or freed the disk, and asked for a recovery: otherwise it is a violation.
  `failed` is accepted, outside the 3,000 too, only at the stop point `create linking_recorded`, with the bytes found,
  and in the case added below.
- **Changed before the freeze (2026-12-30), not an original rule.** `failed / publication_private_file_unidentified`, after
  a kill, is accepted too, outside the 3,000 and counted apart. The first rule left the campaign `INCOMPLET` for it. It was
  seen once on `b37da3ed`, for 30 creations killed at random: the creation was killed before its private file was
  identified, and the server says for good that it cannot certify it. That answer is documented and loses nothing. It is
  accepted only if the registry shows the campaign's own kill between the start and that answer, if the exact bytes are
  found (the report says where: journal, private file or note), and if the path holds nothing or those exact bytes, with no
  person's note touched. Missing bytes or any other content is a violation; without a proven kill, or for any other reason,
  the campaign stays `INCOMPLET`. The report gives the number out of the creations killed.
- **Not required.** Some disappearances of an agent's version cannot be asked of the server (replaced again before it had
  any occasion to look). Their bytes are still required, and the report prints how many there were.
- **Made precise before the freeze (2026-12-30), after a red pilot; not the original text.** On `670ee358`, a confirmed agent
  version was rewritten twice without confirmation: the first rewrite kept its lines, the second dropped some. The server
  rightly opened an alert on the confirmed version; the judge only looked at the agent's previous write and called it false.
  An alert on a confirmed agent version that is not required is a `false-alert` when the head it names kept every line of
  that version. It is tolerated when that head lost one of them, and, counted apart, when the campaign does not know that head. It is tolerated too on an older confirmed version
  that already carried the lost lines, since the journal reports a line under the version that first held it. No alert that
  was required stops being so.
- **Made precise after a red campaign (2026-12-30); not the original text.** On the frozen candidate `b3ef4480`, after 153
  saves and no lost byte, a person dropped a line that two confirmed agent versions held. The server opened a right alert:
  it quoted the line and named the version that dropped it. The person then saved again and lost nothing. The judge
  compared the alert with the last content only, and counted a loss without an alert. An alert under an older agent
  version now counts when its head is one of the changes that took lines of this version away, and every line missing
  from the last content must be quoted by an open alert whose own head lacks it. No alert, a closed one, one that does not
  quote the line, or one whose head is a content from before the loss keeps the verdict `ROUGE`. An alert under the exact
  version still covers that version, even if more lines leave later.
- **Setting added the same day.** The server sets the dates of some notes in fields named `created_at` and `updated_at`.
  The save journal excuses the normal update of the date fields it knows, and its README asks for `managedDateFields` when
  they do not have the default names. The campaign had not set it, so a version displaced on a dated note opened one alert
  too many. It sets it now; `dates-undeclared` shows what happens without it.
- **Stop.** The first blocking defect stops the campaign and gives back its cause. Any correction of the server, the
  journal or the judge starts the count again. If the same family of defect comes back on a corrected version, the
  launcher refuses to start: the owner decides, and `--arbitrated` records that decision.

## Who knows what

- `actor.mjs` plays a tranche. It writes the exact bytes of each save and its intention to its registry, flushed to disk,
  **before** attempting the save. It judges nothing.
- `judge.mjs` runs in its own process while no server runs. It imports nothing of the product. It looks for every expected
  version itself, on the disk and in a private copy of the journal's SQLite files, and recomputes every digest. An answer
  of the server is a claim to check, never a proof. What it cannot read makes the run invalid, never green.
- `calibrate.mjs` proves the judge before any measure. 48 faults must each be caught **for its own reason**: 7 faulty
  servers, 20 damaged stores or disks, 4 unreadable inputs, 2 stop points wrongly held for reached, 2 missing proofs of
  an unknown outcome, 1 unknown outcome without its race, 3 on identical versions, 3 on a creation answered `failed`, 2
  alerts opened on an agent's version whose lines were all still there, 3 on an alert that names an earlier change than the
  last one, 1 save journal that was not told which fields hold the dates. The untouched system, the real stop points, one
  proven unknown outcome, the identical versions, one creation killed too early, and a right alert that is not required
  (one confirmed version, then two), a person's second save after a signalled loss, and the dates the server sets must be
  green. One fault missed, and the launcher does not start. When the product
  does not raise the alert on a displaced version, or opens it under another plan, the control stores the alert a
  correct product would store, says so, and records `productSignalsDisplaced: false`: the judge is then proven, and the
  campaign will be red.
- `faults.mjs` holds those faults, `system.mjs` drives the server, `fingerprint.mjs` binds a result to the exact server,
  journal and judge, `run.mjs` plays and reports, `launch.mjs` chains everything.
- `reproduce-displaced.mjs` shows in four short cases which signal a person can see for a displaced version.

A round mixes creations, replacements, a person's saves (in place or by rename), deletions, renames, an older version
brought back, stale plans, two agents on one base, concurrent saves, SIGKILL at a random moment to the server, its
worker or both, one of the product's stop points, restarts, and a checkpoint judged at its end.

The stop between the alert and the settlement is the campaign's own (`witness.mjs`): preloaded in the write worker, it stops
that process as soon as the save journal's `recordDisplacement` has returned. It works on any version, with no change to the
server. A stop point fires once per armed server, so that the next plan can settle the stopped one.

A new case of displaced version is one name in `EXCHANGES` (`rules.mjs`) and one entry in `CASES` (`actor.mjs`); its minimum,
its place in a pilot and its line in the verdict follow. To play one alone on a built checkout:
`node actor.mjs --repo <checkout> --dir <new directory> --seed 11 --profile displaced --case <identical|empty|next|recorded|outage>`.

To displace one text again, the campaign first closes the alert of its synthetic journal through the store, as the
extension does. The operator command `resolve.cjs` only takes an answer typed by a person in a terminal, and the campaign
does not get around that.

A full disk is a real one: the vault with its staging directory, the save journal and the server's state each live in a
small memory filesystem, filled to its last byte between a plan and its apply.

## What it does not cover

Other devices are simulated by writes to one disk; no real Sync; no phone; no capture inside Obsidian; a killed process
is not a power cut. An alert is checked up to the answer of the tool, not up to a person who sees it, and nobody plays the
restoration of a version: the judge checks that its exact bytes are there. Not played either: a program that held the note
open before the exchange and writes to it afterwards; the kept file next to the note removed by someone else while the save
journal refuses the displaced version; its parent folder renamed meanwhile; a version of another device that never arrived.
