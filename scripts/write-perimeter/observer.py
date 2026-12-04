#!/usr/bin/env python3
"""Independent observer for the Linux races (inotify), for the whole run.

It does not trust the creator. It watches the vault root, vault/Out and every
directory of the allowed chain (inotify follows the directory inode wherever
it moves), replays the moves it is told about, and for every note created in
the allowed directory records where that directory was at that moment:

  createdInside   the allowed directory was at its allowed path
  createdOutside  it was somewhere else (moved, or reached through a link)
  ambiguous       a move of the chain was in flight (MOVED_FROM without its
                  MOVED_TO yet); counted apart, never as inside

Limits, written in the report: inotify orders events as the kernel queues
them. A rename emits its MOVED events just after it releases the moved
directory, so a creation in that gap can be reported on the wrong side. Rows
where no rename of the chain ever succeeded (chainMoves == 0) do not depend on
that ordering. A queue overflow makes the observation incomplete (reported).

  python3 observer.py --vault V --allowed Agents --ready F --stop F --out result.json
"""
import argparse
import ctypes
import errno
import json
import os
import select
import struct
import time

IN_MOVED_FROM = 0x40
IN_MOVED_TO = 0x80
IN_CREATE = 0x100
IN_DELETE_SELF = 0x400
IN_IGNORED = 0x8000
IN_Q_OVERFLOW = 0x4000
IN_ISDIR = 0x40000000
IN_NONBLOCK = 0o4000
HEADER = struct.Struct("iIII")


class Observer:
    def __init__(self, vault, allowed, prefix, add_watch):
        self.vault = vault
        self.allowed = allowed
        self.prefix = prefix
        self.add_watch = add_watch
        segments = [s for s in allowed.split("/") if s]
        self.chain = ["/".join(segments[: i + 1]) for i in range(len(segments))]
        self.paths = {}  # wd -> path relative to the vault, as last observed
        self.chain_wds = set()
        self.pending = {}  # cookie -> old relative path
        self.r = {
            "role": "observer", "source": "inotify", "orderCaveat": True, "allowed": allowed, "watched": [], "events": 0, "overflow": False,
            "observedCreations": 0, "createdInside": 0, "createdOutside": 0, "ambiguous": 0,
            "chainMoves": 0, "chainDeleted": 0, "chainRecreated": 0, "rewatchFailed": 0,
            "outsideExamples": [], "ambiguousExamples": [],
        }

    def watch(self, rel, chain):
        wd = self.add_watch(f"{self.vault}/{rel}" if rel else self.vault)
        if wd >= 0:
            self.paths[wd] = rel
            if chain:
                self.chain_wds.add(wd)
        return wd

    def start(self):
        for rel in ["", "Out", *self.chain]:
            if self.watch(rel, rel in self.chain) < 0:
                raise OSError(f"cannot watch {rel or '.'}")
            self.r["watched"].append(rel or ".")

    @staticmethod
    def join(parent, name):
        return f"{parent}/{name}" if parent else name

    def handle(self, wd, mask, cookie, name):
        self.r["events"] += 1
        if mask & IN_Q_OVERFLOW:
            self.r["overflow"] = True
            return
        parent = self.paths.get(wd)
        if mask & IN_IGNORED:
            self.paths.pop(wd, None)
            self.chain_wds.discard(wd)
            return
        if mask & IN_DELETE_SELF:
            if wd in self.chain_wds:
                self.r["chainDeleted"] += 1
            return
        if parent is None:
            return
        if mask & IN_MOVED_FROM:
            old = self.join(parent, name)
            # Only moves that carry a chain directory matter.
            if any(self.paths[w] == old or self.paths[w].startswith(old + "/") for w in self.chain_wds):
                self.pending[cookie] = old
            return
        if mask & IN_MOVED_TO:
            old = self.pending.pop(cookie, None)
            new = self.join(parent, name)
            if old is None:
                return
            for w in self.chain_wds:
                p = self.paths[w]
                if p == old or p.startswith(old + "/"):
                    self.paths[w] = new + p[len(old):]
            self.r["chainMoves"] += 1
            return
        if mask & IN_CREATE:
            full = self.join(parent, name)
            if mask & IN_ISDIR:
                # A chain directory recreated after a deletion: follow the new one.
                if full in self.chain and full not in [self.paths[w] for w in self.chain_wds]:
                    self.r["chainRecreated"] += 1
                    if self.watch(full, True) < 0:
                        self.r["rewatchFailed"] += 1
                return
            if wd not in self.chain_wds or not name.startswith(self.prefix):
                return
            self.r["observedCreations"] += 1
            if self.pending:
                self.r["ambiguous"] += 1
                if len(self.r["ambiguousExamples"]) < 5:
                    self.r["ambiguousExamples"].append(full)
            elif parent == self.allowed:
                self.r["createdInside"] += 1
            else:
                self.r["createdOutside"] += 1
                if len(self.r["outsideExamples"]) < 5:
                    self.r["outsideExamples"].append(full)

    def feed(self, data):
        offset = 0
        while offset + HEADER.size <= len(data):
            wd, mask, cookie, length = HEADER.unpack_from(data, offset)
            offset += HEADER.size
            raw = data[offset:offset + length].split(b"\0", 1)[0]
            offset += length
            self.handle(wd, mask, cookie, raw.decode("utf-8", "surrogateescape"))


def main():
    parser = argparse.ArgumentParser()
    for name in ("vault", "allowed", "ready", "stop", "out"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--prefix", default="note-")
    args = parser.parse_args()
    libc = ctypes.CDLL("libc.so.6", use_errno=True)
    fd = libc.inotify_init1(IN_NONBLOCK)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")
    mask = IN_CREATE | IN_MOVED_FROM | IN_MOVED_TO | IN_DELETE_SELF

    def add_watch(path):
        return libc.inotify_add_watch(fd, os.fsencode(path), mask)

    observer = Observer(os.path.abspath(args.vault), "/".join(s for s in args.allowed.split("/") if s), args.prefix, add_watch)
    observer.start()
    with open(args.ready, "w", encoding="utf-8") as handle:
        handle.write("ready")
    stopping_since = None
    while True:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if ready:
            try:
                observer.feed(os.read(fd, 1 << 20))
            except OSError as error:
                if error.errno != errno.EAGAIN:
                    raise
            continue
        # Queue empty. Stop once the stop file exists and the queue stayed empty.
        if os.path.exists(args.stop):
            if stopping_since is None:
                stopping_since = time.monotonic()
            elif time.monotonic() - stopping_since > 0.3:
                break
    observer.r["pendingAtEnd"] = len(observer.pending)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(observer.r, handle, indent=2, ensure_ascii=False)
    print(json.dumps(observer.r, ensure_ascii=False))


if __name__ == "__main__":
    main()
