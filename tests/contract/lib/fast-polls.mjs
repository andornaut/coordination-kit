// Loaded with --import into a process that polls for wakes, so that a case waits for a poll and
// not for the shipped interval of seconds.
const { setInterval } = globalThis;
globalThis.setInterval = (callback, ms, ...args) =>
  setInterval(callback, Math.min(ms, 50), ...args);
