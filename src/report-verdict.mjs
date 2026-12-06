// Validate and capture verdicts once so later rendering cannot change the outcome.
export function snapshotVerdicts(result, errorMessage) {
  const scenarios = result?.scenarios;
  const success = result?.success;
  if (!Array.isArray(scenarios) || typeof success !== 'boolean') {
    throw new TypeError(errorMessage);
  }
  const count = scenarios.length;
  if (!Number.isInteger(count) || count < 1 || count > 0xffffffff) {
    throw new TypeError(errorMessage);
  }
  const snapshot = [];
  for (let index = 0; index < count; index += 1) {
    if (!Object.hasOwn(scenarios, index)) throw new TypeError(errorMessage);
    const report = scenarios[index];
    const scenario = report?.scenario;
    const passed = report?.passed;
    if (typeof scenario !== 'string' || typeof passed !== 'boolean') {
      throw new TypeError(errorMessage);
    }
    snapshot.push({ scenario, passed, report });
  }
  if (success !== snapshot.every(({ passed }) => passed)) throw new TypeError(errorMessage);
  return snapshot;
}
