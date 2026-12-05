"use strict";
// Tests that wait for a release rule.
//
// The journal releases nothing while no release rule is qualified (releaseVersions refuses).
// Some tests were written for the earlier purge and expect a saved version, a blob or a resolved
// alert to be released after its retention time, or a full journal to free space. Their
// expectation is kept unchanged and wrapped in expectsRelease(); the test is declared with
// awaitingRelease(). Such a test:
// - is reported apart as TODO "en attente : règle de libération non qualifiée", never as passed;
// - fails for real if anything else fails before the release expectation (an alert missing,
//   a loss the monotonic oracle saw, a crash), or if it finishes without reaching an
//   expectation that waits for a release (it would then be misclassified);
// - fails for real if a release expectation is met while releases are disabled.
const { AssertionError } = require("node:assert");

const RELEASE_PENDING = "en attente : règle de libération non qualifiée";
const pending = [];

class ReleaseAwaited extends Error {
  constructor(cause) {
    super(RELEASE_PENDING + " (" + String(cause?.message ?? cause).split("\n")[0].slice(0, 160) + ")", { cause });
    this.name = "ReleaseAwaited";
  }
}

// Only the failure the wrapped expectation can produce while nothing is released counts as waiting:
// "assertion" an assertion that something was released, "capacity" a capture that needed released
// space, "timeout" a wait for a purge report that never comes. Any other failure stays a failure.
const KINDS = {
  assertion: error => error instanceof AssertionError,
  capacity: error => error?.code === "JOURNAL_CAPACITY",
  timeout: error => error?.name === "AbortError" || error?.name === "TimeoutError",
};

function met() {
  return new Error("A release expectation was met although releases are disabled: something removed saved data");
}

function expectsRelease(expectation, kind = "assertion") {
  const waitsForRelease = KINDS[kind];
  if (!waitsForRelease) throw new Error("Unknown release expectation: " + kind);
  let result;
  try {
    result = expectation();
  } catch (error) {
    if (waitsForRelease(error)) throw new ReleaseAwaited(error);
    throw error;
  }
  if (result && typeof result.then === "function") {
    return result.then(() => { throw met(); }, error => {
      throw waitsForRelease(error) ? new ReleaseAwaited(error) : error;
    });
  }
  throw met();
}

function awaitingRelease(fn) {
  const wrapped = async function (t, ...rest) {
    try {
      await fn.call(this, t, ...rest);
    } catch (error) {
      if (error instanceof ReleaseAwaited) {
        pending.push(t.name);
        t.todo(RELEASE_PENDING);
      }
      throw error;
    }
    throw new Error("Declared as waiting for a release, but no release expectation was reached");
  };
  return wrapped;
}

// In a loop over cases, collects the cases that expect a release so the protective cases still run.
// settle() then reports the test as waiting for a release if any case expected one.
function releaseCollector() {
  const awaited = [];
  return {
    expect(expectation, kind) {
      try {
        expectsRelease(expectation, kind);
      } catch (error) {
        if (!(error instanceof ReleaseAwaited)) throw error;
        awaited.push(error);
      }
    },
    get count() { return awaited.length; },
    settle() {
      if (awaited.length) {
        throw new ReleaseAwaited(new Error(awaited.length + " case(s) wait for a release, first: " +
          String(awaited[0].cause?.message ?? "").split("\n")[0]));
      }
    },
  };
}

process.on("exit", () => {
  if (pending.length) {
    process.stderr.write(`[${RELEASE_PENDING}] ${pending.length} test(s) en attente, jamais comptés comme réussis :\n` +
      pending.map(name => "  - " + name + "\n").join(""));
  }
});

module.exports = { RELEASE_PENDING, awaitingRelease, expectsRelease, releaseCollector, ReleaseAwaited, pendingReleases: () => [...pending] };
