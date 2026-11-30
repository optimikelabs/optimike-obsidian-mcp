--------------------------- MODULE VaultWrite ---------------------------
EXTENDS FiniteSets
CONSTANTS Files, RequireFlush
VARIABLES phase, disk, durable, stage, witnesses, owner, heartbeat, superseded

vars == <<phase, disk, durable, stage, witnesses, owner, heartbeat, superseded>>
Values == {"old", "new", "sync", "absent"}
Phases == {"planned", "sealed", "applying", "uncertain", "conflict", "committed"}

Init ==
  /\ phase = "planned"
  /\ disk = [f \in Files |-> "old"]
  /\ durable = disk
  /\ stage = [f \in Files |-> "empty"]
  /\ witnesses = [f \in Files |-> "absent"]
  /\ owner = FALSE
  /\ heartbeat = "stale"
  /\ superseded = {}

Seal ==
  /\ phase = "planned"
  /\ phase' = "sealed"
  /\ UNCHANGED <<disk, durable, stage, witnesses, owner, heartbeat, superseded>>

Acquire ==
  /\ ~owner
  /\ phase \in {"sealed", "applying"}
  /\ heartbeat = "bound"
  /\ owner' = TRUE
  /\ UNCHANGED <<phase, disk, durable, stage, witnesses, heartbeat, superseded>>

Preflight ==
  /\ owner /\ phase = "sealed"
  /\ phase' = IF \A f \in Files : disk[f] = "old" THEN "applying" ELSE "conflict"
  /\ owner' = (phase' = "applying")
  /\ UNCHANGED <<disk, durable, stage, witnesses, heartbeat, superseded>>

Prepare(f) ==
  /\ owner /\ phase = "applying" /\ stage[f] = "empty"
  /\ disk[f] = "old"
  /\ stage' = [stage EXCEPT ![f] = "prepared"]
  /\ UNCHANGED <<phase, disk, durable, witnesses, owner, heartbeat, superseded>>

Publish(f) ==
  /\ owner /\ phase = "applying" /\ stage[f] = "prepared"
  /\ heartbeat = "bound"
  \* The final CAS read can be invalidated. The native exchange keeps the
  \* exact displaced bytes even when Sync arrives between that read and swap.
  /\ witnesses' = [witnesses EXCEPT ![f] = disk[f]]
  /\ disk' = [disk EXCEPT ![f] = "new"]
  /\ stage' = [stage EXCEPT ![f] = "published"]
  /\ UNCHANGED <<phase, durable, owner, heartbeat, superseded>>

Flush(f) ==
  /\ owner /\ phase = "applying" /\ stage[f] = "published"
  /\ durable' = [durable EXCEPT ![f] = disk[f]]
  /\ UNCHANGED <<phase, disk, stage, witnesses, owner, heartbeat, superseded>>

Confirm ==
  /\ owner /\ phase = "applying"
  /\ \A f \in Files : stage[f] = "published" /\ disk[f] = "new" /\ witnesses[f] = "old"
                    /\ (~RequireFlush \/ durable[f] = "new")
  /\ phase' = "committed"
  /\ owner' = FALSE
  /\ UNCHANGED <<disk, durable, stage, witnesses, heartbeat, superseded>>

Refuse ==
  /\ owner /\ phase = "applying"
  /\ \E f \in Files :
    \/ stage[f] = "published" /\ (disk[f] # "new" \/ witnesses[f] # "old")
    \/ stage[f] # "published" /\ disk[f] # "old"
  /\ phase' = IF \E f \in Files : stage[f] = "published" THEN "uncertain" ELSE "conflict"
  /\ owner' = FALSE
  /\ UNCHANGED <<disk, durable, stage, witnesses, heartbeat, superseded>>

Crash ==
  /\ owner \/ disk # durable
  /\ owner' = FALSE
  /\ disk' = durable
  /\ stage' = IF phase = "applying"
      THEN [f \in Files |-> IF stage[f] = "published" /\ durable[f] = "old" /\ witnesses[f] = "old"
                            THEN "prepared" ELSE stage[f]]
      ELSE stage
  /\ UNCHANGED <<phase, durable, witnesses, heartbeat, superseded>>

SyncWrite(f, value) ==
  /\ value \in {"sync", "absent"}
  /\ disk' = [disk EXCEPT ![f] = value]
  /\ durable' = [durable EXCEPT ![f] = value]
  /\ superseded' = IF phase = "committed" THEN superseded \cup {f} ELSE superseded
  /\ UNCHANGED <<phase, stage, witnesses, owner, heartbeat>>

SyncChangeWitness(f, value) ==
  /\ phase = "applying" /\ stage[f] = "published"
  /\ value \in {"sync", "absent"}
  /\ witnesses' = [witnesses EXCEPT ![f] = value]
  /\ UNCHANGED <<phase, disk, durable, stage, owner, heartbeat, superseded>>

SetHeartbeat ==
  /\ heartbeat' \in {"bound", "stale", "wrong-path"}
  /\ UNCHANGED <<phase, disk, durable, stage, witnesses, owner, superseded>>

Next ==
  \/ Seal \/ Acquire \/ Preflight \/ Confirm \/ Refuse \/ Crash \/ SetHeartbeat
  \/ \E f \in Files : Prepare(f) \/ Publish(f) \/ Flush(f)
       \/ (\E value \in {"sync", "absent"} : SyncWrite(f, value) \/ SyncChangeWitness(f, value))
  \/ UNCHANGED vars \* Sync reads have no state effect.

TypeOK ==
  /\ phase \in Phases /\ disk \in [Files -> Values] /\ durable \in [Files -> Values]
  /\ stage \in [Files -> {"empty", "prepared", "published"}]
  /\ witnesses \in [Files -> Values] /\ owner \in BOOLEAN
  /\ heartbeat \in {"bound", "stale", "wrong-path"} /\ superseded \subseteq Files

NoUnexplainedLoss ==
  phase = "committed" => \A f \in Files \ superseded : disk[f] = "new" /\ durable[f] = "new"

NoFalseConfirmation ==
  phase = "committed" => \A f \in Files : stage[f] = "published" /\ witnesses[f] = "old"

NoTerminalOwner == phase \in {"committed", "conflict", "uncertain"} => ~owner
=========================================================================
