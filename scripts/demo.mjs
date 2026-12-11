import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../src/mock.mjs';

async function main(args) {
  let broken = false;
  let mode;
  let format;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--broken' && !broken) {
      broken = true;
    } else if (['--lost-ack', '--timeouts', '--retry-matrix', '--concurrency', '--identity-conflicts', '--async-ack'].includes(args[i]) &&
        mode === undefined) {
      mode = args[i];
    } else if (args[i] === '--format' && format === undefined &&
        ['json', 'sarif', 'junit'].includes(args[i + 1])) {
      format = args[++i];
    } else {
      console.error('Usage: node scripts/demo.mjs [--broken] [--lost-ack|--timeouts|--retry-matrix|--concurrency|--identity-conflicts|--async-ack] [--format json|sarif|junit]');
      return 2;
    }
  }

  const lostAck = mode === '--lost-ack';
  const timeouts = mode === '--timeouts';
  const retryMatrix = mode === '--retry-matrix';
  const concurrency = mode === '--concurrency';
  const identityConflicts = mode === '--identity-conflicts';
  const asyncAck = mode === '--async-ack';
  const secret = `whsec_${randomBytes(32).toString('base64')}`;
  const receiver = await startMock({ secret, dedupe: lostAck || retryMatrix || concurrency || identityConflicts || asyncAck || !broken,
    unsafeForgetLostAckDedupe: lostAck && broken,
    unsafeForgetCommitted503Dedupe: retryMatrix && broken,
    unsafeCoalesceDistinctEvents: concurrency && broken,
    unsafeInspectCollisionBeforeAuth: identityConflicts && broken,
    unsafeAsyncAckRequeueReplay: asyncAck && broken });
  let directory;
  let configWritten = false;
  try {
    directory = await mkdtemp(join(tmpdir(), 'wfl-demo-'));
    const configPath = join(directory, 'lab.json');
    const config = lostAck ? { ...receiver.config, lostAckAfterCommit: true } :
      timeouts ? { ...receiver.config, timeoutAfterCommit: true, timeoutBeforeCommit: true,
        timeoutMs: 1500 } : retryMatrix ? { ...receiver.config, retryAfterTransientFailure: true,
        retryAfterRateLimit: true, retryAfterCommittedError: true } : concurrency ?
        { ...receiver.config, concurrentDuplicateDeliveries: 4, concurrentDistinctDeliveries: 4 } : identityConflicts ?
        { ...receiver.config, concurrentConflictingEventIdPayload: true, conflictingEventIdPayload: true,
          rejectUnauthenticatedCollision: true } : asyncAck ?
        { ...receiver.config, asyncAckDelivery: true } : receiver.config;
    await writeFile(configPath, JSON.stringify(config), { flag: 'wx' });
    configWritten = true;
    const cli = fileURLToPath(new URL('../bin/wfl.mjs', import.meta.url));
    const env = { WFL_SECRET: secret };
    if (process.platform === 'win32' && process.env.SystemRoot) {
      env.SystemRoot = process.env.SystemRoot;
    }
    return await new Promise((resolve, reject) => {
      const cliArgs = [cli, 'run', configPath];
      if (format !== undefined) cliArgs.push('--format', format);
      if (concurrency) cliArgs.push('--require-scenario', 'concurrent_duplicate_delivery',
        '--require-scenario', 'concurrent_distinct_delivery');
      if (identityConflicts) cliArgs.push('--require-scenario', 'concurrent_signed_event_id_collision',
        '--require-scenario', 'signed_event_id_payload_conflict',
        '--require-scenario', 'unauthenticated_event_id_collision');
      if (asyncAck) cliArgs.push('--require-scenario', 'async_ack_dedupe');
      const child = spawn(process.execPath, cliArgs, {
        env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', (code) => resolve([0, 1, 2].includes(code) ? code : 2));
    });
  } finally {
    try {
      await receiver.stop();
    } finally {
      if (directory) {
        if (configWritten) await unlink(join(directory, 'lab.json'));
        await rmdir(directory);
      }
    }
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('Demo execution failed: check local Node.js and loopback availability');
  process.exitCode = 2;
}
