// A clock that jumps to the next sleeper, so concurrent waits take no real time.

export function virtualClock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Run CHANGE when the clock reaches AT. */
  at: (at: number, change: () => void) => void;
} {
  let now = 0;
  let scheduled = false;
  const sleepers: { at: number; wake: () => void }[] = [];
  const advance = () => {
    scheduled = false;
    const next = Math.min(...sleepers.map(({ at }) => at));
    now = Math.max(now, next);
    for (const sleeper of sleepers.filter(({ at }) => at <= next)) {
      sleepers.splice(sleepers.indexOf(sleeper), 1);
      sleeper.wake();
    }
    schedule();
  };
  const schedule = () => {
    if (!scheduled && sleepers.length) {
      scheduled = true;
      // Every other runnable step finishes before time passes.
      setImmediate(advance);
    }
  };
  const add = (at: number, wake: () => void) => {
    sleepers.push({ at, wake });
    schedule();
  };
  return {
    now: () => now,
    sleep: (ms) =>
      new Promise((done) => {
        add(now + ms, done);
      }),
    at: (at, change) => void sleepers.push({ at, wake: change }),
  };
}
