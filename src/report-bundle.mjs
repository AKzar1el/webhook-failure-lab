import { lstat, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listScenarios, requireScenarios } from './scenario-plan.mjs';
import { snapshotVerdicts } from './report-verdict.mjs';
import { toJunit, toJunitExecutionError } from './junit.mjs';
import { toSarif, toSarifExecutionError } from './sarif.mjs';
import { uniqueTopLevelFields } from './json-fields.mjs';

const limit = 1024 * 1024;
export class BundleCheckError extends Error {}

// The caller reserves a fresh directory before executing a receiver. Exclusive
// writes preserve existing evidence even if a file appears during execution.
export async function writeReportBundle(directory, result) {
  const reports = result === undefined ? [
    ['report.xml', toJunitExecutionError()],
    ['report.sarif', JSON.stringify(toSarifExecutionError(), null, 2)],
  ] : [
    ['report.json', JSON.stringify(result, null, 2)],
    ['report.xml', toJunit(result)],
    ['report.sarif', JSON.stringify(toSarif(result), null, 2)],
  ];
  let saved = true;
  for (const [file, report] of reports) {
    try {
      await writeFile(join(directory, file), report + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch { saved = false; }
  }
  return saved;
}

async function readBoundedFile(path, name) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > limit) throw new Error();
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > limit) throw new Error();
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } finally { await handle.close(); }
  } catch {
    throw new BundleCheckError(`Cannot read ${name}: expected an original UTF-8 regular file up to 1 MiB`);
  }
}

const readArtifact = (directory, name) => readBoundedFile(join(directory, name), name);

export async function matchCoverage(planPath, coverage) {
  const text = (await readBoundedFile(planPath, 'plan file')).replace(/^\uFEFF/, '');
  let plan;
  try {
    plan = JSON.parse(text);
    uniqueTopLevelFields(text, 'Ambiguous plan');
    if (!plan || plan.configurationValid !== true || plan.receiverVerified !== false ||
        Object.keys(plan).length !== 3 || !Array.isArray(plan.plannedScenarios) ||
        !plan.plannedScenarios.every(id => typeof id === 'string')) throw new Error();
  } catch {
    throw new BundleCheckError('Invalid plan: expected check-config --plan JSON output');
  }
  if (coverage.length !== plan.plannedScenarios.length ||
      coverage.some((id, i) => id !== plan.plannedScenarios[i])) {
    throw new BundleCheckError('Scenario coverage does not match planned scenarios in order');
  }
}

// Reproduce the emitted serializers, never rerun deliveries or trust a report as proof of origin.
export async function checkBundle(directory, required, planPath) {
  if (!(await lstat(directory).catch(() => null))?.isDirectory()) {
    throw new BundleCheckError('Expected an existing local report directory');
  }
  // Only an absent JSON artifact and the exact two execution-error reports
  // can establish a consistent incomplete run. Never infer a receiver verdict.
  const jsonMissing = await lstat(join(directory, 'report.json')).then(() => false,
    error => error.code === 'ENOENT');
  if (jsonMissing) {
    if (await readArtifact(directory, 'report.xml') !== toJunitExecutionError() + '\n') {
      throw new BundleCheckError('report.xml does not match an execution-error bundle');
    }
    if (await readArtifact(directory, 'report.sarif') !== JSON.stringify(toSarifExecutionError(), null, 2) + '\n') {
      throw new BundleCheckError('report.sarif does not match an execution-error bundle');
    }
    requireScenarios([], required);
    if (planPath !== undefined) throw new BundleCheckError('Cannot match plan: execution-error bundle has no completed coverage');
    return { bundleConsistent: true, executionSuccessful: false, coverage: [] };
  }
  const json = await readArtifact(directory, 'report.json');
  let result;
  let coverage;
  try {
    result = JSON.parse(json);
    const verdicts = snapshotVerdicts(result, 'Invalid verdict');
    const catalog = listScenarios();
    const ids = catalog.map(({ id }) => id);
    const baseline = catalog.filter(({ configuration }) => Object.keys(configuration).length === 0);
    coverage = verdicts.map(({ scenario }) => scenario);
    if (!Array.isArray(result.coverage) || result.coverage.length !== coverage.length ||
        coverage.some((id, i) => result.coverage[i] !== id || ids.indexOf(id) < 0 ||
          (i > 0 && ids.indexOf(id) <= ids.indexOf(coverage[i - 1]))) ||
        baseline.some(({ id }, i) => coverage[i] !== id) ||
        json !== JSON.stringify(result, null, 2) + '\n') throw new Error();
  } catch {
    throw new BundleCheckError('Invalid report.json: expected a completed original verdict with ordered scenario coverage');
  }
  requireScenarios(coverage, required);
  if (await readArtifact(directory, 'report.xml') !== toJunit(result) + '\n') {
    throw new BundleCheckError('report.xml does not match the JSON verdict');
  }
  if (await readArtifact(directory, 'report.sarif') !== JSON.stringify(toSarif(result), null, 2) + '\n') {
    throw new BundleCheckError('report.sarif does not match the JSON verdict');
  }
  if (planPath !== undefined) await matchCoverage(planPath, coverage);
  return { bundleConsistent: true, success: result.success, coverage };
}
