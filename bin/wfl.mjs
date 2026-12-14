#!/usr/bin/env node
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { uniqueTopLevelFields } from '../src/json-fields.mjs';
import { runLab, validateLabConfig } from '../src/run.mjs';
import { listScenarios, planScenarios, requireScenarios, ScenarioRequirementError } from '../src/scenario-plan.mjs';
import { toSarif, toSarifExecutionError } from '../src/sarif.mjs';
import { toJunit, toJunitExecutionError } from '../src/junit.mjs';
import { checkBundle, matchCoverage, BundleCheckError } from '../src/report-bundle.mjs';

async function readStdinConfig() {
  if (process.stdin.isTTY) throw new Error('Configuration stdin requires piped JSON');
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new Error('Configuration stdin exceeds 1 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function parseArguments(args) {
  const [command, path, ...flags] = args;
  if (!path || !['check-config', 'check-bundle', 'run'].includes(command)) return null;
  const checking = command !== 'run';
  const bundleChecking = command === 'check-bundle';
  let planning = false;
  let format;
  let output;
  let reportDir;
  let matchPlan;
  const required = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--plan' && checking && !bundleChecking && !planning) {
      planning = true;
    } else if (flag === '--format' && !checking && format === undefined) {
      format = flags[++i];
      if (!['json', 'sarif', 'junit'].includes(format)) return null;
    } else if (flag === '--output' && !bundleChecking && output === undefined) {
      output = flags[++i];
      if (!output || output.startsWith('-')) return null;
    } else if (flag === '--report-dir' && !checking && reportDir === undefined) {
      reportDir = flags[++i];
      if (!reportDir || reportDir.startsWith('-')) return null;
    } else if (flag === '--require-scenario') {
      const id = flags[++i];
      if (!id || id.startsWith('--')) return null;
      required.push(id);
    } else if (flag === '--match-plan' && (bundleChecking || !checking) && matchPlan === undefined) {
      matchPlan = flags[++i];
      if (!matchPlan || matchPlan.startsWith('-')) return null;
    } else {
      return null;
    }
  }
  if (reportDir !== undefined && (format !== undefined || output !== undefined)) return null;
  if (checking && !planning && output !== undefined) return null;
  return { path, checking, bundleChecking, planning, format: format ?? 'json', required, output, reportDir, matchPlan };
}

async function checkReportOutput(path) {
  // Windows can silently interpret a trailing separator as a file name.
  // Reject directory-shaped paths consistently before any receiver effect.
  if (path.endsWith('/') || path.endsWith(sep)) throw new Error('Report output must be a file');
  // Reject existing artifacts before the receiver sees any deliveries. The
  // exclusive write below also protects files created after this preflight.
  if (!(await stat(dirname(path))).isDirectory()) throw new Error('Invalid report directory');
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Report already exists');
}

async function emitReport(report, output, label = 'report') {
  if (output === undefined) {
    console.log(report);
    return true;
  }
  try {
    await writeFile(output, report + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    console.error(`Unable to save ${label} output: use a new writable file path`);
    return false;
  }
}

async function emitBundle(directory, result) {
  // Serialize one completed result, not three separate receiver executions.
  // An incomplete run has execution-error artifacts but no JSON verdict.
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
    if (!await emitReport(report, join(directory, file))) saved = false;
  }
  return saved;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === 'list-scenarios') {
    console.log(JSON.stringify({ scenarios: listScenarios() }, null, 2));
    return 0;
  }
  const parsed = parseArguments(args);
  if (!parsed) {
    console.error('Usage: webhook-failure-lab run <local-config.json|-> [--format json|sarif|junit] [--output NEW_FILE] [--match-plan PLAN_FILE] [--require-scenario ID]...\n' +
      '       webhook-failure-lab run <local-config.json|-> --report-dir NEW_DIR [--match-plan PLAN_FILE] [--require-scenario ID]...\n' +
      '       webhook-failure-lab check-config <local-config.json|-> [--plan [--output NEW_FILE]] [--require-scenario ID]...\n' +
      '       webhook-failure-lab check-bundle <existing-report-dir> [--match-plan PLAN_FILE] [--require-scenario ID]...\n' +
      '       webhook-failure-lab list-scenarios');
    return 2;
  }
  const { path, checking, bundleChecking, planning, format, required, output, reportDir, matchPlan } = parsed;
  if (bundleChecking) {
    try {
      const summary = await checkBundle(path, required, matchPlan);
      console.log(JSON.stringify(summary));
      if (summary.executionSuccessful === false) return 2;
      return summary.success ? 0 : 1;
    } catch (error) {
      console.error('Unable to check bundle: ' + (error instanceof BundleCheckError ||
        error instanceof ScenarioRequirementError ? error.message : 'Invalid report bundle'));
      return 2;
    }
  }
  if (reportDir !== undefined) {
    try {
      // Exclusive directory creation reserves the artifact namespace before HTTP.
      await mkdir(reportDir, { mode: 0o700 });
    } catch {
      console.error('Invalid report directory: use a new directory in an existing writable parent');
      return 2;
    }
  }
  if (output !== undefined) {
    try {
      await checkReportOutput(output);
    } catch {
      console.error(`Invalid ${checking ? 'plan' : 'report'} output: use a new file in an existing writable directory`);
      return 2;
    }
  }
  try {
    // Reject invalid bytes rather than silently changing configured URL paths or queries.
    // TextDecoder strips a leading UTF-8 BOM by default.
    const bytes = path === '-' ? await readStdinConfig() : await readFile(path).catch(error => {
      if (checking) throw new Error('Cannot read local configuration file');
      throw error;
    });
    const configText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let config;
    try {
      config = JSON.parse(configText);
    } catch (error) {
      // V8 syntax errors can include raw configuration text in CLI logs.
      if (!(error instanceof SyntaxError)) throw error;
      throw new SyntaxError('Configuration is not valid JSON');
    }
    // JSON.parse silently keeps the last occurrence of a repeated key.
    // Reject ambiguous configuration before opening any loopback connection.
    uniqueTopLevelFields(configText, 'Configuration must have unique top-level fields');
    const credentials = { secret: process.env.WFL_SECRET,
      previousSecret: process.env.WFL_PREVIOUS_SECRET, retiredSecret: process.env.WFL_RETIRED_SECRET,
      tenantBSecret: process.env.WFL_TENANT_B_SECRET, strictConfigFields: true };
    if (checking || required.length || matchPlan !== undefined) {
      const options = validateLabConfig(config, credentials);
      const planned = planScenarios(options);
      requireScenarios(planned, required);
      if (matchPlan !== undefined) await matchCoverage(matchPlan, planned);
      if (checking) {
        const report = JSON.stringify({ configurationValid: true, receiverVerified: false,
          ...(planning ? { plannedScenarios: planned } : {}) });
        return await emitReport(report, output, 'plan') ? 0 : 2;
      }
    }
    const result = await runLab(config, credentials);
    if (reportDir !== undefined) {
      if (!await emitBundle(reportDir, result)) return 2;
      return result.success ? 0 : 1;
    }
    const report = format === 'junit' ? toJunit(result) :
      JSON.stringify(format === 'sarif' ? toSarif(result) : result, null, 2);
    if (!await emitReport(report, output)) return 2;
    return result.success ? 0 : 1;
  } catch (error) {
    if (checking) {
      console.error(`Unable to validate configuration: ${error.message}`);
    } else if (reportDir !== undefined || format === 'sarif' || format === 'junit') {
      if (reportDir !== undefined) await emitBundle(reportDir);
      else await emitReport(format === 'junit' ? toJunitExecutionError() :
        JSON.stringify(toSarifExecutionError(), null, 2), output);
      console.error(error instanceof ScenarioRequirementError || error instanceof BundleCheckError ? `Unable to verify: ${error.message}` :
        'Unable to verify: check local configuration and receiver availability');
    } else {
      console.error(`Unable to verify: ${error.message}`);
    }
    return 2;
  }
}
process.exitCode = await main();
