// Stable report IDs in runner execution order. Accept only the validated option snapshot.
const baseline = ['valid_delivery', 'duplicate_delivery', 'tampered_body', 'stale_timestamp'];
const optional = [
  ['mixedCaseWebhookHeaders', 'mixed_case_header_replay'],
  ['chunkedSignedUtf8Replay', 'chunked_utf8_signed_replay'],
  ['rejectMalformedSignedPayload', 'malformed_signed_payload_retry'],
  ['rejectWrongContentTypeRetry', 'wrong_content_type_retry'],
  ['rejectWrongHttpMethodRetry', 'wrong_http_method_retry'],
  ['rejectUnsupportedContentEncodingRetry', 'unsupported_content_encoding_retry'],
  ['acceptJsonCharsetContentType', 'json_charset_content_type'],
  ['rawJsonSignatureBytes', 'raw_json_signature_bytes'],
  ['rejectInvalidSignedEventSchema', 'invalid_signed_event_schema_retry'],
  ['rejectDuplicateJsonDataKey', 'duplicate_json_data_key_retry'],
  ['rejectDuplicateNestedResourceId', 'duplicate_nested_resource_id_retry'],
  ['rejectMissingSignatureRetry', 'missing_signature_retry'],
  ['rejectUnsupportedSignatureVersion', 'unsupported_signature_version_retry'],
  ['rejectMissingTimestampRetry', 'missing_timestamp_retry'],
  ['rejectMissingEventIdRetry', 'missing_event_id_retry'],
  ['rejectDuplicateWireEventIdRetry', 'duplicate_wire_event_id_retry'],
  ['rejectIdenticalWireEventIdRetry', 'identical_duplicate_wire_event_id_retry'],
  ['rejectDuplicateWireTimestampRetry', 'duplicate_wire_timestamp_retry'],
  ['rejectDuplicateWireSignatureRetry', 'duplicate_wire_signature_retry'],
  ['rejectDuplicateWireContentTypeRetry', 'duplicate_wire_content_type_retry'],
  ['rejectDuplicateWireContentEncodingRetry', 'duplicate_wire_content_encoding_retry'],
  ['rejectInvalidUtf8Retry', 'invalid_utf8_signed_retry'],
  ['rejectOversizedSignedPayload', 'oversized_signed_payload_retry'],
  ['rejectOversizedGzipRetry', 'oversized_gzip_retry'],
  ['rejectMalformedGzipRetry', 'malformed_gzip_retry'],
  ['retryAfterRejectedSignature', 'retry_after_rejected_signature'],
  ['concurrentDuplicateDeliveries', 'concurrent_duplicate_delivery'],
  ['concurrentDistinctDeliveries', 'concurrent_distinct_delivery'],
  ['concurrentConflictingEventIdPayload', 'concurrent_signed_event_id_collision'],
  ['retryAfterTransientFailure', 'retry_after_transient_failure'],
  ['retryAfterRateLimit', 'retry_after_rate_limit'],
  ['lostAckAfterCommit', 'lost_ack_after_commit'],
  ['timeoutAfterCommit', 'client_timeout_after_commit'],
  ['timeoutBeforeCommit', 'client_timeout_before_commit'],
  ['versionedOutOfOrderUpdates', 'versioned_out_of_order_update'],
  ['retryAfterCommittedError', 'retry_after_committed_503'],
  ['outOfOrderStateTransitions', 'out_of_order_state_transition'],
  ['delayedCreationReplayAfterActivation', 'delayed_creation_replay_after_activation'],
  ['secretRotation', 'secret_rotation_grace_and_retirement'],
  ['rejectRetiredKeyDuplicate', 'retired_key_cached_duplicate'],
  ['restartAfterCommit', 'restart_preserves_idempotency'],
  ['crashAfterPersist', 'crash_after_persist_before_ack', 'crash_after_persist_parallel_retries'],
  ['crashBeforeCommit', 'crash_before_commit_retry', 'crash_before_commit_parallel_retries'],
  ['conflictingEventIdPayload', 'signed_event_id_payload_conflict'],
  ['tenantScopedEventIds', 'tenant_scoped_signed_event_ids'],
  ['distinctEventsSameResource', 'distinct_events_same_resource'],
  ['distinctIdsIdenticalBody', 'distinct_ids_identical_signed_body'],
  ['caseSensitiveEventIds', 'case_sensitive_event_ids'],
  ['prototypePropertyEventIds', 'prototype_property_event_ids'],
  ['resignedDuplicateDelivery', 'resigned_duplicate_delivery'],
  ['concurrentResignedDuplicateDelivery', 'concurrent_resigned_duplicate_delivery'],
  ['rejectFutureSignedTimestamp', 'future_signed_timestamp'],
  ['rejectTamperedDuplicateSignature', 'tampered_duplicate_signature'],
  ['rejectUnsignedCachedDuplicate', 'unsigned_cached_duplicate'],
  ['rejectStaleDuplicateSignature', 'stale_cached_duplicate_signature'],
  ['rejectFutureDuplicateSignature', 'future_cached_duplicate_signature'],
  ['rejectUnauthenticatedCollision', 'unauthenticated_event_id_collision'],
  ['multiSignatureHeader', 'multi_signature_header'],
  ['rejectNoncanonicalTimestamp', 'noncanonical_signed_timestamp'],
  ['rejectTamperedEventId', 'tampered_webhook_id_header'],
  ['asyncAckDelivery', 'async_ack_dedupe'],
  ['partialBodyUploadAbort', 'partial_body_upload_abort_retry'],
  ['abortedChunkedUploadRetry', 'aborted_chunked_upload_retry'],
  ['keepAliveConnectionIsolation', 'keep_alive_connection_isolation'],
  ['retentionWindowSeconds', 'retention_boundary_stale_replay'],
];

export function planScenarios(options) {
  const planned = [...baseline];
  for (const [option, scenario, parallelScenario] of optional) {
    if (options[option] !== undefined && options[option] !== false) {
      planned.push(parallelScenario && options.parallelCrashRecoveryRetries !== undefined
        ? parallelScenario : scenario);
    }
  }
  return planned;
}

// Examples enable one contract at a time; the catalog never reads credentials or a config file.
export function listScenarios() {
  const scenarios = baseline.map(id => ({ id, configuration: {} }));
  const sampleValues = { concurrentDuplicateDeliveries: 2, concurrentDistinctDeliveries: 2,
    retentionWindowSeconds: 2 };
  const controllers = { restartAfterCommit: 'restartReceiver', crashAfterPersist: 'recoverReceiver',
    crashBeforeCommit: 'recoverReceiver', retentionWindowSeconds: 'advanceReceiverTime' };
  for (const [option, id, parallelId] of optional) {
    const configuration = { [option]: sampleValues[option] ?? true };
    const controller = controllers[option];
    const entry = { id, configuration, ...(controller ? { controller } : {}) };
    if (option === 'secretRotation' || option === 'rejectRetiredKeyDuplicate') {
      entry.additionalSecrets = ['WFL_PREVIOUS_SECRET', 'WFL_RETIRED_SECRET'];
    } else if (option === 'tenantScopedEventIds') {
      entry.additionalSecrets = ['WFL_TENANT_B_SECRET'];
    }
    scenarios.push(entry);
    if (parallelId) {
      scenarios.push({ ...entry, id: parallelId,
        configuration: { ...configuration, parallelCrashRecoveryRetries: 2 } });
    }
  }
  return scenarios;
}

const knownScenarios = new Set([...baseline, ...optional.flatMap(([, ...ids]) => ids)]);

export class ScenarioRequirementError extends Error {}

export function requireScenarios(planned, required) {
  const enabled = new Set(planned);
  for (const id of required) {
    // Unknown argument values may contain private data; never echo them.
    if (!knownScenarios.has(id)) throw new ScenarioRequirementError('Unknown required scenario ID; use a stable report scenario ID');
    if (!enabled.has(id)) throw new ScenarioRequirementError(`Required scenario is not enabled: ${id}`);
  }
}
