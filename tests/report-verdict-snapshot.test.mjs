import test from 'node:test';
import assert from 'node:assert/strict';
import { toJunit } from '../src/junit.mjs';
import { toSarif } from '../src/sarif.mjs';

const exporters = [
  ['JUnit', toJunit, (output) => {
    assert.match(output, /<testsuites tests="1" failures="1" errors="0">/);
    assert.match(output, /<failure type="receiver-contract">/);
  }],
  ['SARIF', toSarif, (output) => {
    assert.deepEqual(output.runs[0].results.map(({ ruleId }) => ruleId),
      ['WFL_VALID_DELIVERY']);
  }],
];

for (const [name, exportResult, assertFailure] of exporters) {
  test(`${name} retains the validated failure when a verdict getter changes`, () => {
    let reads = 0;
    const report = {
      scenario: 'valid_delivery',
      get passed() { return ++reads > 2; },
    };
    assertFailure(exportResult({ success: false, scenarios: [report] }));
    assert.equal(reads, 1);
  });

  test(`${name} does not trust caller-controlled scenario array methods`, () => {
    const scenarios = [{ scenario: 'valid_delivery', passed: false }];
    scenarios.filter = () => [];
    assertFailure(exportResult({ success: false, scenarios }));
  });

  test(`${name} validates a single captured scenario count`, () => {
    let reads = 0;
    const scenarios = new Proxy([{ scenario: 'valid_delivery', passed: false }], {
      get(target, property, receiver) {
        if (property === 'length') return ++reads === 1 ? 1 : 0;
        return Reflect.get(target, property, receiver);
      },
    });
    assertFailure(exportResult({ success: false, scenarios }));
    assert.equal(reads, 1);
  });
}
