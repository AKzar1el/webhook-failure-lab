import { evidenceFor, safeScenario } from './report-evidence.mjs';
import { snapshotVerdicts } from './report-verdict.mjs';

// JUnit XML intentionally exports only synthetic scenario IDs and allowlisted observations.
const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
const caveat = 'Receiver-reported observations are not proof of external exactly-once business effects.';

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapSuite(tests, failures, errors, testCases) {
  return [
    declaration,
    `<testsuites tests="${tests}" failures="${failures}" errors="${errors}">`,
    `  <testsuite name="Webhook Failure Lab" tests="${tests}" failures="${failures}" errors="${errors}">`,
    ...testCases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

export function toJunit(result) {
  const scenarios = snapshotVerdicts(result, 'JUnit export requires a completed webhook lab result');
  const names = scenarios.map(({ scenario }) => safeScenario(scenario));
  if (new Set(names).size !== names.length) {
    throw new TypeError('JUnit export requires a completed webhook lab result');
  }
  const cases = scenarios.flatMap(({ passed, report }, index) => {
    const name = names[index];
    if (passed) {
      return [`    <testcase classname="WebhookFailureLab" name="${name}" />`];
    }
    const evidence = escapeXml(JSON.stringify(evidenceFor(report)));
    return [
      `    <testcase classname="WebhookFailureLab" name="${name}">`,
      `      <failure type="receiver-contract">Observed: ${evidence}. ${caveat}</failure>`,
      '    </testcase>',
    ];
  });
  const failures = scenarios.filter(({ passed }) => !passed).length;
  return wrapSuite(scenarios.length, failures, 0, cases);
}

// An incomplete run is a tool error, never evidence of an incorrect receiver.
export function toJunitExecutionError() {
  return wrapSuite(1, 0, 1, [
    '    <testcase classname="WebhookFailureLab" name="execution">',
    '      <error type="execution">Could not complete local webhook verification. Check configuration and receiver availability; no contract verdict established.</error>',
    '    </testcase>',
  ]);
}
