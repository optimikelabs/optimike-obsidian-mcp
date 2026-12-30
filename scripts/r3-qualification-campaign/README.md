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
- **Minimum passages**, on top of the random draw, counted only when really reached: 10 for each of the 11 stop points,
  30 deletions, 30 renames, 3 for each of the 7 full-disk cases. A missing one leaves the campaign `INCOMPLET`.
  "Reached" is never deduced from a refusal, a timeout or a missing answer: the process that stops itself leaves a witness
  naming the point (`witness.mjs`), and a write placed just before an exchange must have been consumed there.
- **Unknown outcomes.** One can be accepted, outside the 3,000: `save_journal_publication_pending`, when a person saved
  after the exchange and before its confirmation. The registry must show that race, the exact bytes of both must be found,
  and an open notice must name this plan and this note after a restart. A missing proof is a violation
  (`unproven-unknown`); the same answer without the race, or any other unknown outcome, leaves the campaign `INCOMPLET`.
  `failed` is accepted, outside the 3,000 too, only at the stop point `create linking_recorded`, with the bytes found.
- **Not required.** Some disappearances of an agent's version cannot be asked of the server (replaced again before it had
  any occasion to look). Their bytes are still required, and the report prints how many there were.
- **Stop.** The first blocking defect stops the campaign and gives back its cause. Any correction of the server, the
  journal or the judge starts the count again. If the same family of defect comes back on a corrected version, the
  launcher refuses to start: the owner decides, and `--arbitrated` records that decision.

## Who knows what

- `actor.mjs` plays a tranche. It writes the exact bytes of each save and its intention to its registry, flushed to disk,
  **before** attempting the save. It judges nothing.
- `judge.mjs` runs in its own process while no server runs. It imports nothing of the product. It looks for every expected
  version itself, on the disk and in a private copy of the journal's SQLite files, and recomputes every digest. An answer
  of the server is a claim to check, never a proof. What it cannot read makes the run invalid, never green.
- `calibrate.mjs` proves the judge before any measure. 30 faults must each be caught **for its own reason**: 7 faulty
  servers, 14 damaged stores or disks, 4 unreadable inputs, 2 stop points wrongly held for reached, 2 missing proofs of an
  unknown outcome, 1 unknown outcome without its race. The untouched system, the real stop points and one proven unknown
  outcome must be green. One fault missed, and the launcher does not start. When the product does not raise the alert on a
  displaced version, the control adds the alert a correct product would store, says so, and records
  `productSignalsDisplaced: false`: the judge is then proven, and the campaign will be red.
- `faults.mjs` holds those faults, `system.mjs` drives the server, `fingerprint.mjs` binds a result to the exact server,
  journal and judge, `run.mjs` plays and reports, `launch.mjs` chains everything.
- `reproduce-displaced.mjs` shows in four short cases which signal a person can see for a displaced version.

A round mixes creations, replacements, a person's saves (in place or by rename), deletions, renames, an older version
brought back, stale plans, two agents on one base, concurrent saves, SIGKILL at a random moment to the server, its
worker or both, one of the product's stop points, restarts, and a checkpoint judged at its end.

A full disk is a real one: the vault with its staging directory, the save journal and the server's state each live in a
small memory filesystem, filled to its last byte between a plan and its apply.

## What it does not cover

Other devices are simulated by writes to one disk; no real Sync; no phone; no capture inside Obsidian; a killed process
is not a power cut. An alert is checked up to the answer of the tool, not up to a person who sees it, and nobody plays the
restoration of a version: the judge checks that its exact bytes are there. Two limits documented by the product are not reached either: a writer that holds the note open by
descriptor across the exchange, and a version of another device that never arrived.
