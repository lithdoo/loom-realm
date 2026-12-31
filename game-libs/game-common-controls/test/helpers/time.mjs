// Node 20 shipped the array signature, newer test runners use options.
export function timerClock(t) {
  const clock = t.mock.timers;
  try {
    clock.enable({ apis: ["setTimeout"] });
  } catch (error) {
    if (error.code !== "ERR_INVALID_ARG_TYPE") throw error;
    clock.enable(["setTimeout"]);
  }
  return clock;
}
