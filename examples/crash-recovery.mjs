// Local-only programmatic example. Never run this controller against a deployed receiver.
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLab } from '../src/run.mjs';
import { toJunit, toJunitExecutionError } from '../src/junit.mjs';
import { toSarif, toSarifExecutionError } from '../src/sarif.mjs';

// Only fixed lifecycle labels may reach stderr; exception text can contain
// temporary paths, local endpoints or signing material.
class RecoveryExecutionError extends Error {
  constructor(stage) {
    super('Local recovery execution failed');
    this.stage = stage;
  }
}

function describeFailure(error) {
  if (!(error instanceof RecoveryExecutionError)) return 'unknown-stage';
  return error.stage + (error.cleanupStage ? `; cleanup also failed at ${error.cleanupStage}` : '');
}

async function within(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Local receiver deadline exceeded')), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function launchReceiver(secret, statePath, { loseDedupe = false, raceOnRecovery = false,
  poisonDedupe = false } = {}) {
  const env = { WFL_TEST_SECRET: secret, WFL_TEST_STATE_PATH: statePath,
    WFL_TEST_CRASH_LOSE_DEDUPE: loseDedupe ? '1' : '0',
    WFL_TEST_RACY_RECOVERY: raceOnRecovery ? '1' : '0',
    WFL_TEST_PRECRASH_POISON_DEDUPE: poisonDedupe ? '1' : '0' };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }
  const child = fork(fileURLToPath(new URL('../tests/fixtures/restart-receiver.mjs', import.meta.url)),
    [], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  // Keep the child handle even if readiness fails, so cleanup can await its exit.
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.on('error', () => { /* Close/deadline is the bounded failure path. */ });
  const ready = new Promise(resolve => child.once('message', resolve));
  return { child, closed, ready };
}

async function readReady(receiver) {
  const message = await within(Promise.race([receiver.ready, receiver.closed.then(() => null)]), 10000);
  if (message?.type !== 'ready' || !message.config) throw new Error('Local receiver not ready');
  return message.config;
}

async function stopReceiver(receiver) {
  const { child, closed } = receiver;
  if (child.exitCode === null && child.signalCode === null && child.connected) {
    child.send({ type: 'shutdown' }, () => {});
  }
  try {
    await within(closed, 4000);
  } catch {
    // Only the child created by this example may be terminated. Do not remove
    // its temporary state until the process has actually stopped.
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await within(closed, 4000);
    throw new Error('Local receiver did not stop gracefully');
  }
}

async function verifyCrashRecovery({ broken, precommitRace, precommitPoison = false }) {
  let directory, statePath, live, failure;
  let stage = 'temporary-state-setup';
  try {
    directory = await mkdtemp(join(tmpdir(), 'wfl-recovery-example-'));
    statePath = join(directory, 'durable.json');
    const secret = `whsec_${randomBytes(32).toString('base64')}`;
    stage = 'initial-receiver-readiness';
    live = launchReceiver(secret, statePath, { loseDedupe: broken && !precommitRace,
      poisonDedupe: precommitPoison });
    const config = await readReady(live);
    // The runner never spawns or stops a process. This caller-owned controller
    // must establish the real crash, then return the new loopback configuration.
    const recoverReceiver = async () => {
      stage = 'crash-observation';
      const previous = live;
      const { code, signal } = await within(previous.closed, 3000);
      const expectedExitCode = precommitRace ? 48 : 47;
      if (code !== expectedExitCode || signal !== null) throw new Error('Expected the synthetic crash');
      stage = 'replacement-receiver-readiness';
      live = launchReceiver(secret, statePath, { raceOnRecovery: broken && precommitRace });
      const recovered = await readReady(live);
      if (live.child.pid === previous.child.pid) throw new Error('Expected a new receiver process');
      stage = 'recovered-receiver-verification';
      return recovered;
    };
    const recoveryConfig = precommitRace ? { crashBeforeCommit: true, parallelCrashRecoveryRetries: 4 } :
      { crashAfterPersist: true };
    const expectedScenario = precommitRace ? 'crash_before_commit_parallel_retries' :
      'crash_after_persist_before_ack';
    stage = 'initial-receiver-verification';
    const result = await runLab({ ...config, ...recoveryConfig }, { secret, recoverReceiver });
    if (!result.scenarios.some(({ scenario }) => scenario === expectedScenario)) {
      throw new Error('Required recovery scenario was not executed');
    }
    return result;
  } catch {
    failure = new RecoveryExecutionError(stage);
    throw failure;
  } finally {
    let cleanupStage = 'receiver-shutdown';
    try {
      if (live) await stopReceiver(live);
      cleanupStage = 'temporary-state-cleanup';
      if (statePath) await unlink(statePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (directory) await rmdir(directory);
    } catch {
      // Do not obscure an earlier lifecycle failure with a cleanup error.
      if (failure) failure.cleanupStage = cleanupStage;
      else throw new RecoveryExecutionError(cleanupStage);
    }
  }
}

function parseArgs(args) {
  let broken = false;
  let precommitRace = false;
  let precommitPoison = false;
  let format;
  let ciDir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--broken' && !broken) broken = true;
    else if (args[i] === '--precommit-race' && !precommitRace) precommitRace = true;
    else if (args[i] === '--precommit-poison' && !precommitPoison) precommitPoison = true;
    else if (args[i] === '--format' && format === undefined &&
      ['json', 'junit', 'sarif'].includes(args[i + 1])) format = args[++i];
    else if (args[i] === '--ci-dir' && ciDir === undefined &&
      args[i + 1] && !args[i + 1].startsWith('-')) ciDir = args[++i];
    else return null;
  }
  if (ciDir !== undefined && (precommitRace || format !== undefined)) return null;
  if (precommitPoison && (broken || precommitRace || ciDir !== undefined)) return null;
  return { broken, precommitRace: precommitRace || precommitPoison, precommitPoison,
    ciDir, format: format ?? 'json' };
}

async function runCiMatrix({ ciDir, broken }) {
  // A fresh directory and exclusive file creation preserve earlier evidence.
  await mkdir(ciDir);
  let exitCode = 0;
  for (const [file, precommitRace] of [['postcommit.xml', false], ['precommit.xml', true]]) {
    let report;
    try {
      const result = await verifyCrashRecovery({ broken, precommitRace });
      report = toJunit(result);
      if (!result.success) exitCode = Math.max(exitCode, 1);
    } catch (error) {
      report = toJunitExecutionError();
      exitCode = 2;
      console.error(`${file}: recovery execution failed at ${describeFailure(error)}; see its JUnit execution error`);
    }
    try {
      await writeFile(join(ciDir, file), report, { encoding: 'utf8', flag: 'wx' });
    } catch {
      exitCode = 2;
      console.error(`${file}: could not save a recovery report`);
    }
  }
  return exitCode;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error('Usage: node examples/crash-recovery.mjs [--broken] [--precommit-race] [--format json|junit|sarif] or --precommit-poison [--format json|junit|sarif] or [--broken] --ci-dir <new-directory>');
    return 2;
  }
  try {
    if (options.ciDir !== undefined) return await runCiMatrix(options);
    const result = await verifyCrashRecovery(options);
    console.log(options.format === 'junit' ? toJunit(result) :
      JSON.stringify(options.format === 'sarif' ? toSarif(result) : result, null, 2));
    return result.success ? 0 : 1;
  } catch (error) {
    if (options.ciDir !== undefined) {
      console.error('Recovery CI matrix could not start: use a new writable directory with an existing parent');
      return 2;
    }
    if (options.format === 'junit') console.log(toJunitExecutionError());
    if (options.format === 'sarif') console.log(JSON.stringify(toSarifExecutionError(), null, 2));
    console.error(`Recovery example could not complete at ${describeFailure(error)}: check local Node.js and loopback availability`);
    return 2;
  }
}

process.exitCode = await main();
