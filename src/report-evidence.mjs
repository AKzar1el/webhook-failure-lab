// Only runLab's fixed scenario names may appear in externally shared CI reports.
// Keep this list aligned with src/run.mjs, including conditional crash variants.
const knownScenarioIds = new Set(`
  aborted_chunked_upload_retry async_ack_dedupe case_sensitive_event_ids
  chunked_utf8_signed_replay client_timeout_after_commit client_timeout_before_commit
  concurrent_distinct_delivery concurrent_duplicate_delivery concurrent_resigned_duplicate_delivery
  concurrent_signed_event_id_collision crash_after_persist_before_ack
  crash_after_persist_parallel_retries crash_before_commit_retry
  crash_before_commit_parallel_retries delayed_creation_replay_after_activation
  distinct_events_same_resource distinct_ids_identical_signed_body duplicate_delivery
  duplicate_json_data_key_retry duplicate_nested_resource_id_retry
  duplicate_wire_content_encoding_retry duplicate_wire_content_type_retry
  duplicate_wire_event_id_retry duplicate_wire_signature_retry duplicate_wire_timestamp_retry
  future_cached_duplicate_signature future_signed_timestamp invalid_signed_event_schema_retry
  identical_duplicate_wire_event_id_retry invalid_utf8_signed_retry
  json_charset_content_type keep_alive_connection_isolation
  lost_ack_after_commit malformed_gzip_retry malformed_signed_payload_retry
  missing_event_id_retry missing_signature_retry missing_timestamp_retry mixed_case_header_replay
  multi_signature_header noncanonical_signed_timestamp out_of_order_state_transition
  oversized_gzip_retry oversized_signed_payload_retry partial_body_upload_abort_retry
  prototype_property_event_ids raw_json_signature_bytes resigned_duplicate_delivery
  restart_preserves_idempotency retention_boundary_stale_replay retired_key_cached_duplicate
  retry_after_committed_503 retry_after_rate_limit retry_after_rejected_signature
  retry_after_transient_failure secret_rotation_grace_and_retirement
  signed_event_id_payload_conflict stale_cached_duplicate_signature stale_timestamp
  tampered_body tampered_duplicate_signature tampered_webhook_id_header
  tenant_scoped_signed_event_ids unauthenticated_event_id_collision unsigned_cached_duplicate
  unsupported_content_encoding_retry unsupported_signature_version_retry valid_delivery
  versioned_out_of_order_update wrong_content_type_retry wrong_http_method_retry
`.trim().split(/\s+/));

export function safeScenario(value) {
  return knownScenarioIds.has(value) ? value : 'redacted_invalid_scenario';
}

// Allowlist receiver-reported observations before exporting CI artifacts.
const evidenceFields = [
  'httpStatus', 'httpStatuses',
  'retryAfterZero', 'allowPost',
  'observedProcessedCount', 'observedCounts', 'expectedProcessedCount',
  'observedResourceState', 'expectedResourceState',
  'observedResourceStates', 'expectedResourceStates',
  'observedResourceVersion', 'expectedResourceVersion',
  'observedResourceVersions', 'expectedResourceVersions',
];
const syntheticStates = new Set(['missing', 'created', 'activated']);
const booleanFields = new Set(['retryAfterZero', 'allowPost']);
const httpStatusFields = new Set(['httpStatus', 'httpStatuses']);
const stateFields = new Set([
  'observedResourceState', 'expectedResourceState',
  'observedResourceStates', 'expectedResourceStates',
]);
const listFields = new Set([
  'httpStatuses', 'observedCounts',
  'observedResourceStates', 'expectedResourceStates',
  'observedResourceVersions', 'expectedResourceVersions',
]);

export function evidenceFor(report) {
  const safeScalar = (field, value) => booleanFields.has(field)
    ? typeof value === 'boolean'
    : stateFields.has(field)
      ? typeof value === 'string' && syntheticStates.has(value)
      : httpStatusFields.has(field)
        ? Number.isInteger(value) && value >= 100 && value <= 599
        : Number.isSafeInteger(value) && value >= 0;
  const evidence = {};
  for (const field of evidenceFields) {
    if (!Object.hasOwn(report, field)) continue;
    const value = report[field];
    if (!listFields.has(field)) {
      if (safeScalar(field, value)) evidence[field] = value;
      continue;
    }
    if (!Array.isArray(value)) continue;
    const length = value.length;
    if (!Number.isInteger(length) || length < 0 || length > 16) continue;
    // Export only the values we checked, not caller-owned arrays or their serialization hooks.
    const snapshot = [];
    for (let index = 0; index < length; index++) {
      if (!Object.hasOwn(value, index)) break;
      const item = value[index];
      if (!safeScalar(field, item)) break;
      snapshot.push(item);
    }
    if (snapshot.length === length) evidence[field] = snapshot;
  }
  return evidence;
}
