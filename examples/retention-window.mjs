// Local-only example: advance a disposable receiver's clock, never system time.
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { startExampleReceiver } from './local-receiver.mjs';
import { runLab } from '../src/run.mjs';
import { toJunit, toJunitExecutionError } from '../src/junit.mjs';
import { toSarif, toSarifExecutionError } from '../src/sarif.mjs';
import { writeReportBundle } from '../src/report-bundle.mjs';

async function verifyRetention(broken) {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const retentionWindowSeconds = 60;
  let now = 1700000000;
  const clock = () => now;
  const receiver = await startExampleReceiver({ secret, clock,
    dedupeRetentionSeconds: broken ? retentionWindowSeconds - 2 : retentionWindowSeconds });
  try {
    // The receiver and runner share a synthetic clock, with no wall-clock wait.
    const advanceReceiverTime = seconds => {
      if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error('Invalid clock advance');
      now += seconds;
    };
    const result = await runLab({ ...receiver.config, retentionWindowSeconds },
      { secret, clock, advanceReceiverTime });
    if (!result.coverage.includes('retention_boundary_stale_replay')) {
      throw new Error('Required retention scenario was not executed');
    }
    return result;
  } finally {
    await receiver.stop();
  }
}

function parseArgs(args) {
  let broken = false;
  let format;
  let reportDir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--broken' && !broken) broken = true;
    else if (args[i] === '--format' && format === undefined &&
      ['json', 'junit', 'sarif'].includes(args[i + 1])) format = args[++i];
    else if (args[i] === '--report-dir' && reportDir === undefined &&
      args[i + 1] && !args[i + 1].startsWith('-')) reportDir = args[++i];
    else return null;
  }
  if (reportDir !== undefined && format !== undefined) return null;
  return { broken, format: format ?? 'json', reportDir };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error('Usage: node examples/retention-window.mjs [--broken] [--format json|junit|sarif | --report-dir NEW_DIR]');
    return 2;
  }
  if (options.reportDir !== undefined) {
    try {
      await mkdir(options.reportDir, { mode: 0o700 });
    } catch {
      console.error('Invalid report directory: use a new directory in an existing writable parent');
      return 2;
    }
  }
  try {
    const result = await verifyRetention(options.broken);
    if (options.reportDir !== undefined) {
      if (!await writeReportBundle(options.reportDir, result)) {
        console.error('Unable to save retention report bundle');
        return 2;
      }
      return result.success ? 0 : 1;
    }
    console.log(options.format === 'junit' ? toJunit(result) :
      JSON.stringify(options.format === 'sarif' ? toSarif(result) : result, null, 2));
    return result.success ? 0 : 1;
  } catch {
    if (options.reportDir !== undefined) {
      if (!await writeReportBundle(options.reportDir)) console.error('Unable to save retention execution-error bundle');
    } else {
      if (options.format === 'junit') console.log(toJunitExecutionError());
      if (options.format === 'sarif') console.log(JSON.stringify(toSarifExecutionError(), null, 2));
    }
    console.error('Retention example could not complete: check local Node.js and loopback availability');
    return 2;
  }
}

process.exitCode = await main();
