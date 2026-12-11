#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { uniqueTopLevelFields } from '../src/json-fields.mjs';
import { runLab, validateLabConfig } from '../src/run.mjs';
import { listScenarios, planScenarios, requireScenarios, ScenarioRequirementError } from '../src/scenario-plan.mjs';
import { toSarif, toSarifExecutionError } from '../src/sarif.mjs';
import { toJunit, toJunitExecutionError } from '../src/junit.mjs';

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
  if (!path || !['check-config', 'run'].includes(command)) return null;
  const checking = command === 'check-config';
  let planning = false;
  let format;
  const required = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '--plan' && checking && !planning) {
      planning = true;
    } else if (flag === '--format' && !checking && format === undefined) {
      format = flags[++i];
      if (!['json', 'sarif', 'junit'].includes(format)) return null;
    } else if (flag === '--require-scenario') {
      const id = flags[++i];
      if (!id || id.startsWith('--')) return null;
      required.push(id);
    } else {
      return null;
    }
  }
  return { path, checking, planning, format: format ?? 'json', required };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === 'list-scenarios') {
    console.log(JSON.stringify({ scenarios: listScenarios() }, null, 2));
    return 0;
  }
  const parsed = parseArguments(args);
  if (!parsed) {
    console.error('Usage: webhook-failure-lab run <local-config.json|-> [--format json|sarif|junit] [--require-scenario ID]...\n' +
      '       webhook-failure-lab check-config <local-config.json|-> [--plan] [--require-scenario ID]...\n' +
      '       webhook-failure-lab list-scenarios');
    return 2;
  }
  const { path, checking, planning, format, required } = parsed;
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
    if (checking || required.length) {
      const options = validateLabConfig(config, credentials);
      const planned = planScenarios(options);
      requireScenarios(planned, required);
      if (checking) {
        console.log(JSON.stringify({ configurationValid: true, receiverVerified: false,
          ...(planning ? { plannedScenarios: planned } : {}) }));
        return 0;
      }
    }
    const result = await runLab(config, credentials);
    if (format === 'junit') {
      console.log(toJunit(result));
    } else {
      console.log(JSON.stringify(format === 'sarif' ? toSarif(result) : result, null, 2));
    }
    return result.success ? 0 : 1;
  } catch (error) {
    if (checking) {
      console.error(`Unable to validate configuration: ${error.message}`);
    } else if (format === 'sarif' || format === 'junit') {
      console.log(format === 'junit' ? toJunitExecutionError() :
        JSON.stringify(toSarifExecutionError(), null, 2));
      console.error(error instanceof ScenarioRequirementError ? `Unable to verify: ${error.message}` :
        'Unable to verify: check local configuration and receiver availability');
    } else {
      console.error(`Unable to verify: ${error.message}`);
    }
    return 2;
  }
}
process.exitCode = await main();
