import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceFor } from '../src/report-evidence.mjs';
import { toJunit } from '../src/junit.mjs';
import { toSarif } from '../src/sarif.mjs';

test('sparse observation arrays are not exported as null-valued evidence', () => {
  const report = { httpStatuses: [200, , 503], observedCounts: [1, 2] };
  assert.deepEqual(evidenceFor(report), { observedCounts: [1, 2] });
});

test('dense bounded observations remain in evidence', () => {
  const report = { httpStatuses: [200, 503], observedResourceState: 'created' };
  assert.deepEqual(evidenceFor(report), report);
});

test('CI evidence retains only dense bounded expected checkpoint counts', () => {
  const expectedCounts = [0, 1, 2, 2];
  expectedCounts.toJSON = () => 'PRIVATE_CHECKPOINT';
  const evidence = evidenceFor({ expectedCounts });
  assert.deepEqual(evidence, { expectedCounts: [0, 1, 2, 2] });
  assert.notEqual(evidence.expectedCounts, expectedCounts);
  for (const invalid of [[0, , 2], [0, -1], [1.5], [true], ['PRIVATE_CHECKPOINT'],
    [Number.MAX_SAFE_INTEGER + 1], Array(17).fill(1), '1', null]) {
    assert.deepEqual(evidenceFor({ expectedCounts: invalid }), {});
  }
});

test('CI evidence excludes impossible HTTP statuses without losing valid observations', () => {
  const invalid = { httpStatus: -1, httpStatuses: [200, 999], observedProcessedCount: 2 };
  assert.deepEqual(evidenceFor(invalid), { observedProcessedCount: 2 });
  for (const status of [0, 99, 600, 999]) {
    assert.deepEqual(evidenceFor({ httpStatus: status }), {});
  }
  const valid = { httpStatus: 100, httpStatuses: [100, 599] };
  assert.deepEqual(evidenceFor(valid), valid);
});

test('CI evidence retains only dense bounded expected HTTP status arrays', () => {
  const expectedHttpStatuses = [202, 202, 202];
  expectedHttpStatuses.toJSON = () => 'PRIVATE_STATUS';
  assert.deepEqual(evidenceFor({ expectedHttpStatuses }), { expectedHttpStatuses: [202, 202, 202] });
  for (const invalid of [[202, , 202], [99], [600], [true], ['202'],
    Array(17).fill(202), '202', null]) {
    assert.deepEqual(evidenceFor({ expectedHttpStatuses: invalid }), {});
  }
});

test('CI evidence never exports a field with the wrong primitive type', () => {
  const report = {
    httpStatus: true,
    httpStatuses: [200, 'created'],
    retryAfterZero: 0,
    allowPost: 'POST',
    observedProcessedCount: false,
    expectedProcessedCount: 'missing',
    observedCounts: [1, true],
    observedResourceState: 200,
    expectedResourceState: false,
    observedResourceStates: ['created', 2],
    expectedResourceStates: ['activated', true],
    observedResourceVersion: true,
    expectedResourceVersion: 'created',
    observedResourceVersions: [1, 'missing'],
    expectedResourceVersions: [1, false],
  };
  assert.deepEqual(evidenceFor(report), {});
});

test('valid typed CI evidence remains unchanged', () => {
  const report = {
    httpStatus: 200, httpStatuses: [429, 200], retryAfterZero: false,
    allowPost: true,
    observedProcessedCount: 2, expectedProcessedCount: 2, observedCounts: [1, 2],
    observedResourceState: 'activated', expectedResourceState: 'created',
    observedResourceStates: ['missing', 'created'], expectedResourceStates: ['created'],
    observedResourceVersion: 3, expectedResourceVersion: 3,
    observedResourceVersions: [1, 3], expectedResourceVersions: [3],
  };
  assert.deepEqual(evidenceFor(report), report);
});

test('CI failure evidence retains the Allow POST verdict but not raw header values', () => {
  const marker = 'PRIVATE_ALLOW_HEADER';
  const report = { scenario: 'wrong_http_method_retry', passed: false,
    httpStatuses: [405, 200, 200], observedCounts: [1, 2, 2],
    allowPost: false, allow: marker, headers: { allow: marker } };
  assert.equal(evidenceFor(report).allowPost, false);
  const result = { success: false, scenarios: [report] };
  const junit = toJunit(result);
  const sarif = toSarif(result).runs[0].results[0].message.text;
  assert.match(junit, /&quot;allowPost&quot;:false/);
  assert.match(sarif, /"allowPost":false/);
  assert.ok(!junit.includes(marker));
  assert.ok(!sarif.includes(marker));
});

test('CI failure evidence retains the distinct-signatures verdict without exposing signatures', () => {
  const marker = 'PRIVATE_SIGNATURE_BYTES';
  for (const distinctSignatures of [false, true]) {
    const report = { scenario: 'concurrent_resigned_duplicate_delivery', passed: false,
      distinctSignatures, signatures: [marker, marker], httpStatuses: [200, 200, 200] };
    assert.deepEqual(evidenceFor(report), { distinctSignatures, httpStatuses: [200, 200, 200] });
    const result = { success: false, scenarios: [report] };
    const junit = toJunit(result);
    const sarif = toSarif(result).runs[0].results[0].message.text;
    assert.ok(junit.includes(`&quot;distinctSignatures&quot;:${distinctSignatures}`));
    assert.ok(sarif.includes(`"distinctSignatures":${distinctSignatures}`));
    assert.ok(!junit.includes(marker));
    assert.ok(!sarif.includes(marker));
  }
  for (const distinctSignatures of [0, 1, 'true', null, { signature: marker }]) {
    assert.deepEqual(evidenceFor({ distinctSignatures }), {});
  }
});

test('CI failure evidence distinguishes failed socket reuse from failed deduplication', () => {
  const marker = 'PRIVATE_SOCKET_ADDRESS';
  for (const [sameSocketReused, freshSocketUsed] of [[false, true], [true, false]]) {
    const report = { scenario: 'keep_alive_connection_isolation', passed: false,
      httpStatuses: [200, 200, 200, 200], observedCounts: [2, 3, 3, 3],
      sameSocketReused, freshSocketUsed, socket: { remoteAddress: marker } };
    const { scenario, passed, socket, ...expected } = report;
    assert.deepEqual(evidenceFor(report), expected);
    const result = { success: false, scenarios: [report] };
    const junit = toJunit(result);
    const sarif = toSarif(result).runs[0].results[0].message.text;
    for (const [field, value] of Object.entries({ sameSocketReused, freshSocketUsed })) {
      assert.ok(junit.includes(`&quot;${field}&quot;:${value}`), field);
      assert.ok(sarif.includes(`"${field}":${value}`), field);
    }
    assert.ok(!junit.includes(marker));
    assert.ok(!sarif.includes(marker));
  }
  for (const invalid of [0, 1, 'true', null, { socket: marker }]) {
    assert.deepEqual(evidenceFor({ sameSocketReused: invalid, freshSocketUsed: invalid }), {});
  }
});

test('CI failure evidence preserves recovery outcomes and retry checkpoints', () => {
  const marker = 'PRIVATE_RECEIVER_INSTANCE';
  const report = { scenario: 'client_timeout_before_commit', passed: false,
    firstAttemptOutcome: 'client_timeout', retryHttpStatus: 200,
    replayHttpStatus: 200, observedCountAfterTimeout: 1, expectedCountAfterTimeout: 1,
    observedCountAfterRetry: 1, observedProcessedCount: 1,
    expectedProcessedCount: 2, receiverInstanceIds: [marker] };
  const { scenario, passed, receiverInstanceIds, ...expected } = report;
  assert.deepEqual(evidenceFor(report), expected);
  const result = { success: false, scenarios: [report] };
  const junit = toJunit(result);
  const sarif = toSarif(result).runs[0].results[0].message.text;
  for (const [field, value] of Object.entries(expected)) {
    const fragment = JSON.stringify({ [field]: value }).slice(1, -1);
    assert.ok(junit.includes(fragment.replaceAll('"', '&quot;')), field);
    assert.ok(sarif.includes(fragment), field);
  }
  assert.ok(!junit.includes(marker));
  assert.ok(!sarif.includes(marker));
});

test('CI evidence retains only nonnegative safe integer timeout expectations', () => {
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(evidenceFor({ expectedCountAfterTimeout: value }), { expectedCountAfterTimeout: value });
  }
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, true, '1', null, { private: 'PRIVATE' }]) {
    assert.deepEqual(evidenceFor({ expectedCountAfterTimeout: value }), {});
  }
});

test('CI failure evidence preserves receiver instance change without exporting identifiers', () => {
  const marker = 'PRIVATE_RECEIVER_INSTANCE';
  for (const receiverInstanceChanged of [false, true]) {
    const report = { scenario: 'restart_preserves_idempotency', passed: false,
      receiverInstanceChanged, receiverInstanceIds: [marker, marker], observedCounts: [2, 2, 2] };
    assert.deepEqual(evidenceFor(report), { receiverInstanceChanged, observedCounts: [2, 2, 2] });
    const result = { success: false, scenarios: [report] };
    const junit = toJunit(result);
    const sarif = toSarif(result).runs[0].results[0].message.text;
    assert.ok(junit.includes(`&quot;receiverInstanceChanged&quot;:${receiverInstanceChanged}`));
    assert.ok(sarif.includes(`"receiverInstanceChanged":${receiverInstanceChanged}`));
    assert.ok(!junit.includes(marker));
    assert.ok(!sarif.includes(marker));
  }
  for (const value of [0, 1, 'true', null, { id: marker }]) {
    assert.deepEqual(evidenceFor({ receiverInstanceChanged: value }), {});
  }
});

test('CI failure evidence preserves both transient failure checkpoint counts', () => {
  const marker = 'PRIVATE_RETRY_PAYLOAD';
  const report = { scenario: 'retry_after_transient_failure', passed: false,
    httpStatuses: [503, 200], observedCountAfterFailure: 2,
    expectedCountAfterFailure: 1, observedProcessedCount: 2,
    expectedProcessedCount: 2, payload: marker };
  const { scenario, passed, payload, ...expected } = report;
  assert.deepEqual(evidenceFor(report), expected);
  const result = { success: false, scenarios: [report] };
  const junit = toJunit(result);
  const sarif = toSarif(result).runs[0].results[0].message.text;
  for (const field of ['observedCountAfterFailure', 'expectedCountAfterFailure']) {
    assert.ok(junit.includes(`&quot;${field}&quot;:${report[field]}`), field);
    assert.ok(sarif.includes(`"${field}":${report[field]}`), field);
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, true, '1', null, { payload: marker }]) {
      assert.deepEqual(evidenceFor({ [field]: value }), {});
    }
    assert.deepEqual(evidenceFor({ [field]: 0 }), { [field]: 0 });
  }
  assert.ok(!junit.includes(marker));
  assert.ok(!sarif.includes(marker));
});

test('CI failure evidence preserves gzip fixture preconditions without exporting wire bodies', () => {
  const marker = 'PRIVATE_GZIP_WIRE_BODY';
  const fixtures = [
    { scenario: 'oversized_gzip_retry', compressedBodyBelowLimit: false, inflatedBodyExceedsLimit: true },
    { scenario: 'oversized_gzip_retry', compressedBodyBelowLimit: true, inflatedBodyExceedsLimit: false },
    { scenario: 'malformed_gzip_retry', corruptWireBodiesBelowLimit: false },
    { scenario: 'malformed_gzip_retry', corruptWireBodiesBelowLimit: true },
  ];
  for (const { scenario, ...flags } of fixtures) {
    const report = { scenario, passed: false, ...flags, wireBody: marker };
    assert.deepEqual(evidenceFor(report), flags);
    const result = { success: false, scenarios: [report] };
    const junit = toJunit(result);
    const sarif = toSarif(result).runs[0].results[0].message.text;
    for (const [field, value] of Object.entries(flags)) {
      assert.ok(junit.includes(`&quot;${field}&quot;:${value}`), field);
      assert.ok(sarif.includes(`"${field}":${value}`), field);
    }
    assert.ok(!junit.includes(marker));
    assert.ok(!sarif.includes(marker));
  }
  for (const value of [0, 1, 'true', null, { wireBody: marker }]) {
    assert.deepEqual(evidenceFor({ compressedBodyBelowLimit: value,
      inflatedBodyExceedsLimit: value, corruptWireBodiesBelowLimit: value }), {});
  }
});

test('recovery evidence accepts only canonical outcomes and bounded typed observations', () => {
  for (const firstAttemptOutcome of ['transport_error', 'client_timeout', 'http_100', 'http_599']) {
    assert.deepEqual(evidenceFor({ firstAttemptOutcome }), { firstAttemptOutcome });
  }
  for (const firstAttemptOutcome of ['http_000', 'http_099', 'http_600', 'http_200\n',
    'http_0200', 'transport_error: private', {}, 200, null]) {
    assert.deepEqual(evidenceFor({ firstAttemptOutcome }), {});
  }
  const valid = { retryHttpStatuses: [200, 503], observedCountAfterLostAck: 0 };
  assert.deepEqual(evidenceFor(valid), valid);
  const invalid = { retryHttpStatus: 0, replayHttpStatus: '200', retryHttpStatuses: [200, 999],
    observedCountAfterLostAck: -1, observedCountAfterTimeout: true,
    observedCountAfterRetry: Number.MAX_SAFE_INTEGER + 1 };
  assert.deepEqual(evidenceFor(invalid), {});
  assert.deepEqual(evidenceFor({ retryHttpStatuses: Array(17).fill(200) }), {});
});

test('CI failure evidence distinguishes expected transport faults from observed outcomes', () => {
  for (const [scenario, expectedFirstAttemptOutcome, firstAttemptOutcome] of [
    ['lost_ack_after_commit', 'transport_error', 'client_timeout'],
    ['client_timeout_before_commit', 'client_timeout', 'http_200'],
  ]) {
    const report = { scenario, passed: false, expectedFirstAttemptOutcome, firstAttemptOutcome };
    assert.deepEqual(evidenceFor(report), { firstAttemptOutcome, expectedFirstAttemptOutcome });
    const result = { success: false, scenarios: [report] };
    assert.ok(toJunit(result).includes(`&quot;expectedFirstAttemptOutcome&quot;:&quot;${expectedFirstAttemptOutcome}&quot;`));
    assert.ok(toSarif(result).runs[0].results[0].message.text.includes(
      `"expectedFirstAttemptOutcome":"${expectedFirstAttemptOutcome}"`));
  }
  for (const value of ['http_200', 'transport_error: private', 'PRIVATE', true, null, {}]) {
    assert.deepEqual(evidenceFor({ expectedFirstAttemptOutcome: value }), {});
  }
});

test('CI failure evidence retains the bounded synthetic retention window', () => {
  const marker = 'PRIVATE_RETENTION_CONFIG';
  for (const retentionWindowSeconds of [2, 60, 240]) {
    const report = { scenario: 'retention_boundary_stale_replay', passed: false,
      retentionWindowSeconds, httpStatuses: [200, 200, 200],
      observedCounts: [1, 1, 2], expectedProcessedCount: 1, config: marker };
    const { scenario, passed, config, ...expected } = report;
    assert.deepEqual(evidenceFor(report), expected);
    const result = { success: false, scenarios: [report] };
    const junit = toJunit(result);
    const sarif = toSarif(result).runs[0].results[0].message.text;
    assert.ok(junit.includes(`&quot;retentionWindowSeconds&quot;:${retentionWindowSeconds}`));
    assert.ok(sarif.includes(`"retentionWindowSeconds":${retentionWindowSeconds}`));
    assert.ok(!junit.includes(marker));
    assert.ok(!sarif.includes(marker));
  }
  for (const retentionWindowSeconds of [0, 1, 241, -1, 2.5, '60', true, null, Infinity,
    { config: marker }]) {
    assert.deepEqual(evidenceFor({ retentionWindowSeconds }), {});
  }
});

test('CI evidence omits negative counts and resource versions without hiding valid zeros', () => {
  const observations = {
    httpStatus: 200, retryAfterZero: false,
    observedProcessedCount: -1, expectedProcessedCount: -2,
    observedCounts: [0, -3],
    observedResourceVersion: -1, expectedResourceVersion: -2,
    observedResourceVersions: [1, -1], expectedResourceVersions: [-2],
  };
  assert.deepEqual(evidenceFor(observations), { httpStatus: 200, retryAfterZero: false });
  const zeros = {
    observedProcessedCount: 0, expectedProcessedCount: 0,
    observedCounts: [0, 1], observedResourceVersion: 0,
    expectedResourceVersion: 0, observedResourceVersions: [0, 1],
    expectedResourceVersions: [0],
  };
  assert.deepEqual(evidenceFor(zeros), zeros);
});

test('CI evidence snapshots validated values rather than exporting caller-controlled arrays', () => {
  const marker = 'PRIVATE_42';
  const httpStatuses = [200, 503];
  httpStatuses.toJSON = () => marker;
  const observedCounts = [marker];
  observedCounts.findIndex = () => -1;
  let reads = 0;
  const report = {
    scenario: 'valid_delivery', passed: false, httpStatuses, observedCounts,
    get observedProcessedCount() { return reads++ === 0 ? 2 : marker; },
  };
  const evidence = evidenceFor(report);
  assert.deepEqual(evidence, { httpStatuses: [200, 503], observedProcessedCount: 2 });
  assert.notEqual(evidence.httpStatuses, httpStatuses);
  assert.equal(reads, 1);
  for (const exportReport of [toJunit, toSarif]) {
    reads = 0;
    const output = JSON.stringify(exportReport({ success: false, scenarios: [report] }));
    assert.ok(!output.includes(marker));
  }
});
