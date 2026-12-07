#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { uniqueTopLevelFields } from '../src/json-fields.mjs';
import { runLab } from '../src/run.mjs';
import { toSarif, toSarifExecutionError } from '../src/sarif.mjs';
import { toJunit, toJunitExecutionError } from '../src/junit.mjs';

async function main() {
  const args = process.argv.slice(2);
  const format = args.length === 2 ? 'json'
    : args.length === 4 && args[2] === '--format' ? args[3] : null;
  if (args[0] !== 'run' || !args[1] || !['json', 'sarif', 'junit'].includes(format)) {
    console.error('Usage: webhook-failure-lab run local-config.json [--format json|sarif|junit]');
    return 2;
  }
  try {
    // Reject invalid bytes rather than silently changing configured URL paths or queries.
    // TextDecoder strips a leading UTF-8 BOM by default.
    const configText = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(args[1]));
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
    const result = await runLab(config, { secret: process.env.WFL_SECRET,
      previousSecret: process.env.WFL_PREVIOUS_SECRET, retiredSecret: process.env.WFL_RETIRED_SECRET,
      tenantBSecret: process.env.WFL_TENANT_B_SECRET });
    if (format === 'junit') {
      console.log(toJunit(result));
    } else {
      console.log(JSON.stringify(format === 'sarif' ? toSarif(result) : result, null, 2));
    }
    return result.success ? 0 : 1;
  } catch (error) {
    if (format === 'sarif' || format === 'junit') {
      console.log(format === 'junit' ? toJunitExecutionError() :
        JSON.stringify(toSarifExecutionError(), null, 2));
      console.error('Unable to verify: check local configuration and receiver availability');
    } else {
      console.error(`Unable to verify: ${error.message}`);
    }
    return 2;
  }
}
process.exitCode = await main();
