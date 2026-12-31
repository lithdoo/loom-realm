// Inspect recorded deliveries first, then check only when a new event arrives.
// A timeout reports missing evidence without introducing a polling interval.
export function eventLog() {
  const events = [];
  const waiters = new Set();
  function record(event) {
    events.push(event);
    for (const check of waiters) check();
  }
  function waitFor(predicate, label) {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!predicate()) return;
        waiters.delete(check);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for ${label}`));
      }, 10_000);
      waiters.add(check);
    });
  }
  return { events, record, waitFor };
}
