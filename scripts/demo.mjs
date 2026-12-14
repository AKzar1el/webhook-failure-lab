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
  let reportDir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--broken' && !broken) {
      broken = true;
    } else if (['--lost-ack', '--timeouts', '--retry-matrix', '--concurrency', '--identity-conflicts', '--async-ack', '--key-rotation', '--tenant-isolation', '--version-order', '--resigned-retries', '--dependency-order', '--cached-auth', '--gzip-recovery', '--aborted-uploads', '--payload-validation', '--wire-header-recovery', '--http-contract-recovery', '--transport-framing', '--delivery-identity', '--initial-auth-recovery'].includes(args[i]) &&
        mode === undefined) {
      mode = args[i];
    } else if (args[i] === '--format' && format === undefined && reportDir === undefined &&
        ['json', 'sarif', 'junit'].includes(args[i + 1])) {
      format = args[++i];
    } else if (args[i] === '--report-dir' && reportDir === undefined && format === undefined &&
        args[i + 1] && !args[i + 1].startsWith('-')) {
      reportDir = args[++i];
    } else {
      console.error('Usage: node scripts/demo.mjs [--broken] [--lost-ack|--timeouts|--retry-matrix|--concurrency|--identity-conflicts|--async-ack|--key-rotation|--tenant-isolation|--version-order|--resigned-retries|--dependency-order|--cached-auth|--gzip-recovery|--aborted-uploads|--payload-validation|--wire-header-recovery|--http-contract-recovery|--transport-framing|--delivery-identity|--initial-auth-recovery] [--format json|sarif|junit | --report-dir NEW_DIR]');
      return 2;
    }
  }

  const lostAck = mode === '--lost-ack';
  const timeouts = mode === '--timeouts';
  const retryMatrix = mode === '--retry-matrix';
  const concurrency = mode === '--concurrency';
  const identityConflicts = mode === '--identity-conflicts';
  const asyncAck = mode === '--async-ack';
  const keyRotation = mode === '--key-rotation';
  const tenantIsolation = mode === '--tenant-isolation';
  const versionOrder = mode === '--version-order';
  const resignedRetries = mode === '--resigned-retries';
  const dependencyOrder = mode === '--dependency-order';
  const cachedAuth = mode === '--cached-auth';
  const gzipRecovery = mode === '--gzip-recovery';
  const abortedUploads = mode === '--aborted-uploads';
  const payloadValidation = mode === '--payload-validation';
  const wireHeaderRecovery = mode === '--wire-header-recovery';
  const httpContractRecovery = mode === '--http-contract-recovery';
  const transportFraming = mode === '--transport-framing';
  const deliveryIdentity = mode === '--delivery-identity';
  const initialAuthRecovery = mode === '--initial-auth-recovery';
  const secret = `whsec_${randomBytes(32).toString('base64')}`;
  const previousSecret = keyRotation ? `whsec_${randomBytes(32).toString('base64')}` : undefined;
  const retiredSecret = keyRotation ? `whsec_${randomBytes(32).toString('base64')}` : undefined;
  const tenantBSecret = tenantIsolation ? `whsec_${randomBytes(32).toString('base64')}` : undefined;
  const receiver = await startMock({ secret, previousSecret, retiredSecret, tenantBSecret,
    dedupe: lostAck || retryMatrix || concurrency || identityConflicts || asyncAck || keyRotation || tenantIsolation || versionOrder || resignedRetries || dependencyOrder || cachedAuth || gzipRecovery || abortedUploads || payloadValidation || wireHeaderRecovery || httpContractRecovery || transportFraming || deliveryIdentity || initialAuthRecovery || !broken,
    unsafeForgetLostAckDedupe: lostAck && broken,
    unsafeForgetCommitted503Dedupe: retryMatrix && broken,
    unsafeCoalesceDistinctEvents: concurrency && broken,
    unsafeInspectCollisionBeforeAuth: identityConflicts && broken,
    unsafeAsyncAckRequeueReplay: asyncAck && broken,
    unsafeCommitRetiredDuplicateBeforeReject: keyRotation && broken,
    unsafeGlobalTenantDedupe: tenantIsolation && broken,
    unsafeCommitStaleVersionBeforeReject: versionOrder && broken,
    unsafeRacyResignedDuplicate: resignedRetries && broken,
    unsafeReapplyDelayedCreation: dependencyOrder && broken,
    unsafeCommitFutureDuplicateBeforeReject: cachedAuth && broken,
    unsafeCacheMalformedGzip: gzipRecovery && broken,
    unsafeReserveAbortedChunkId: abortedUploads && broken,
    unsafeCacheInvalidUtf8: payloadValidation && broken,
    unsafeCacheDuplicateContentEncoding: wireHeaderRecovery && broken,
    unsafePoisonUnsupportedEncodingDedupe: httpContractRecovery && broken,
    unsafeConnectionScopedDedupe: transportFraming && broken,
    unsafeInheritedEventIdCache: deliveryIdentity && broken,
    unsafeCacheRejectedSignature: initialAuthRecovery && broken });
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
        { ...receiver.config, asyncAckDelivery: true } : keyRotation ?
        { ...receiver.config, secretRotation: true, rejectRetiredKeyDuplicate: true } : tenantIsolation ?
        { ...receiver.config, tenantScopedEventIds: true } : versionOrder ?
        { ...receiver.config, versionedOutOfOrderUpdates: true } : resignedRetries ?
        { ...receiver.config, resignedDuplicateDelivery: true,
          concurrentResignedDuplicateDelivery: true } : dependencyOrder ?
        { ...receiver.config, outOfOrderStateTransitions: true,
          delayedCreationReplayAfterActivation: true } : cachedAuth ?
        { ...receiver.config, rejectTamperedDuplicateSignature: true,
          rejectUnsignedCachedDuplicate: true, rejectStaleDuplicateSignature: true,
          rejectFutureDuplicateSignature: true } : gzipRecovery ?
        { ...receiver.config, rejectOversizedGzipRetry: true,
          rejectMalformedGzipRetry: true } : abortedUploads ?
        { ...receiver.config, partialBodyUploadAbort: true,
          abortedChunkedUploadRetry: true } : payloadValidation ?
        { ...receiver.config, rejectMalformedSignedPayload: true, rejectInvalidSignedEventSchema: true,
          rejectDuplicateJsonDataKey: true, rejectDuplicateNestedResourceId: true,
          rejectInvalidUtf8Retry: true } : wireHeaderRecovery ?
        { ...receiver.config, rejectDuplicateWireEventIdRetry: true,
          rejectIdenticalWireEventIdRetry: true, rejectDuplicateWireTimestampRetry: true,
          rejectDuplicateWireSignatureRetry: true, rejectDuplicateWireContentTypeRetry: true,
          rejectDuplicateWireContentEncodingRetry: true } : httpContractRecovery ?
        { ...receiver.config, rejectWrongContentTypeRetry: true,
          rejectWrongHttpMethodRetry: true, rejectUnsupportedContentEncodingRetry: true } : transportFraming ?
        { ...receiver.config, chunkedSignedUtf8Replay: true, keepAliveConnectionIsolation: true } : deliveryIdentity ?
        { ...receiver.config, distinctEventsSameResource: true, distinctIdsIdenticalBody: true,
          caseSensitiveEventIds: true, prototypePropertyEventIds: true } : initialAuthRecovery ?
        { ...receiver.config, rejectMissingSignatureRetry: true, rejectUnsupportedSignatureVersion: true,
          rejectMissingTimestampRetry: true, rejectMissingEventIdRetry: true,
          retryAfterRejectedSignature: true } : receiver.config;
    await writeFile(configPath, JSON.stringify(config), { flag: 'wx' });
    configWritten = true;
    const cli = fileURLToPath(new URL('../bin/wfl.mjs', import.meta.url));
    const env = { WFL_SECRET: secret };
    if (keyRotation) {
      env.WFL_PREVIOUS_SECRET = previousSecret;
      env.WFL_RETIRED_SECRET = retiredSecret;
    }
    if (tenantIsolation) env.WFL_TENANT_B_SECRET = tenantBSecret;
    if (process.platform === 'win32' && process.env.SystemRoot) {
      env.SystemRoot = process.env.SystemRoot;
    }
    return await new Promise((resolve, reject) => {
      const cliArgs = [cli, 'run', configPath];
      if (format !== undefined) cliArgs.push('--format', format);
      if (reportDir !== undefined) cliArgs.push('--report-dir', reportDir);
      if (concurrency) cliArgs.push('--require-scenario', 'concurrent_duplicate_delivery',
        '--require-scenario', 'concurrent_distinct_delivery');
      if (identityConflicts) cliArgs.push('--require-scenario', 'concurrent_signed_event_id_collision',
        '--require-scenario', 'signed_event_id_payload_conflict',
        '--require-scenario', 'unauthenticated_event_id_collision');
      if (asyncAck) cliArgs.push('--require-scenario', 'async_ack_dedupe');
      if (keyRotation) cliArgs.push('--require-scenario', 'secret_rotation_grace_and_retirement',
        '--require-scenario', 'retired_key_cached_duplicate');
      if (tenantIsolation) cliArgs.push('--require-scenario', 'tenant_scoped_signed_event_ids');
      if (versionOrder) cliArgs.push('--require-scenario', 'versioned_out_of_order_update');
      if (resignedRetries) cliArgs.push('--require-scenario', 'resigned_duplicate_delivery',
        '--require-scenario', 'concurrent_resigned_duplicate_delivery');
      if (dependencyOrder) cliArgs.push('--require-scenario', 'out_of_order_state_transition',
        '--require-scenario', 'delayed_creation_replay_after_activation');
      if (cachedAuth) cliArgs.push('--require-scenario', 'tampered_duplicate_signature',
        '--require-scenario', 'unsigned_cached_duplicate',
        '--require-scenario', 'stale_cached_duplicate_signature',
        '--require-scenario', 'future_cached_duplicate_signature');
      if (gzipRecovery) cliArgs.push('--require-scenario', 'oversized_gzip_retry',
        '--require-scenario', 'malformed_gzip_retry');
      if (abortedUploads) cliArgs.push('--require-scenario', 'partial_body_upload_abort_retry',
        '--require-scenario', 'aborted_chunked_upload_retry');
      if (payloadValidation) cliArgs.push('--require-scenario', 'malformed_signed_payload_retry',
        '--require-scenario', 'invalid_signed_event_schema_retry',
        '--require-scenario', 'duplicate_json_data_key_retry',
        '--require-scenario', 'duplicate_nested_resource_id_retry',
        '--require-scenario', 'invalid_utf8_signed_retry');
      if (wireHeaderRecovery) cliArgs.push('--require-scenario', 'duplicate_wire_event_id_retry',
        '--require-scenario', 'identical_duplicate_wire_event_id_retry',
        '--require-scenario', 'duplicate_wire_timestamp_retry',
        '--require-scenario', 'duplicate_wire_signature_retry',
        '--require-scenario', 'duplicate_wire_content_type_retry',
        '--require-scenario', 'duplicate_wire_content_encoding_retry');
      if (httpContractRecovery) cliArgs.push('--require-scenario', 'wrong_content_type_retry',
        '--require-scenario', 'wrong_http_method_retry',
        '--require-scenario', 'unsupported_content_encoding_retry');
      if (transportFraming) cliArgs.push('--require-scenario', 'chunked_utf8_signed_replay',
        '--require-scenario', 'keep_alive_connection_isolation');
      if (deliveryIdentity) cliArgs.push('--require-scenario', 'distinct_events_same_resource',
        '--require-scenario', 'distinct_ids_identical_signed_body', '--require-scenario',
        'case_sensitive_event_ids', '--require-scenario', 'prototype_property_event_ids');
      if (initialAuthRecovery) cliArgs.push('--require-scenario', 'missing_signature_retry',
        '--require-scenario', 'unsupported_signature_version_retry', '--require-scenario', 'missing_timestamp_retry',
        '--require-scenario', 'missing_event_id_retry', '--require-scenario', 'retry_after_rejected_signature');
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
