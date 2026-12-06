// Preloaded only by the isolated test fixture. Real worker handlers still run.
const { parentPort } = require("node:worker_threads");
const { mock } = require("node:test");

module.exports = function controlWorkerClock(epoch) {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: epoch });
  const subscribe = parentPort.on;
  parentPort.on = function (type, listener) {
    if (type !== "message") return subscribe.call(this, type, listener);
    return subscribe.call(this, type, request => {
      if (request.type !== "fixture-clock") return listener(request);
      mock.timers.tick(request.now - Date.now());
      // Let the timer enqueue its work before acknowledging the clock change.
      setImmediate(() => parentPort.postMessage({ type: "fixture-clock", now: request.now }));
    });
  };
};
