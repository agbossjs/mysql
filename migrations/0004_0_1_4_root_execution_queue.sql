-- agboss:safety stop-required min-reader 4
-- The durable queue of root executions (agbossjs/agboss#1614, ADR-0045): applied by `agboss migrate db` (or
-- `agboss-mysql migrate`) after 0003_0_1_4_build_is_worker. One new table a 0.1.3 build does not know: beside it that
-- build would not be correct — its erasure does not reach the table and reports that it is done, its snapshot sweep does not
-- see the queued roots — so the instances are stopped. `CREATE TABLE IF NOT EXISTS` makes the file rerunnable.
--
-- One row per root accepted by `app.enqueue`, keyed by (tenant_id, execution_id). `payload` is the JSON text of
-- `{ input, contexts, … }`, or its AEAD ciphertext when the application seals payloads; NULL once an erasure
-- tombstoned the row or a withdrawal of a row with a business key emptied it. `payload_codec` names the compression
-- codec in the clear, so a claim can tell without decoding whether this worker can read the row. A business key is unique
-- per tenant while its digest is kept (a NULL digest is no key: MySQL's unique key lets any number of them be). The
-- schedule slot (#1615) has no unique key yet: it comes with the contract that uses it.
CREATE TABLE IF NOT EXISTS agboss_root_execution_queue (
    tenant_id VARCHAR(255) NOT NULL,
    execution_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NULL,
    workflow VARCHAR(255) NOT NULL,
    start_name VARCHAR(255) NOT NULL,
    status VARCHAR(16) NOT NULL,
    payload LONGTEXT NULL,
    tenant_weight DOUBLE NOT NULL,
    queued_at BIGINT NOT NULL,
    instance_id VARCHAR(255) NULL,
    claimed_at BIGINT NULL,
    ended_at BIGINT NULL,
    build_id VARCHAR(255) NULL,
    snapshot_hash VARCHAR(255) NULL,
    build_sequence INT NULL,
    idempotency_key_digest VARCHAR(255) NULL,
    fingerprint VARCHAR(255) NULL,
    idempotency_expires_at BIGINT NULL,
    schedule_slot_key VARCHAR(255) NULL,
    target_build_id VARCHAR(255) NULL,
    target_profile VARCHAR(255) NULL,
    experiment_id VARCHAR(255) NULL,
    variant_id VARCHAR(255) NULL,
    is_shadow_dry_run TINYINT(1) NULL,
    erased TINYINT(1) NOT NULL DEFAULT 0,
    payload_codec VARCHAR(64) NULL,
    PRIMARY KEY (tenant_id, execution_id),
    UNIQUE KEY agboss_root_execution_queue_key (tenant_id, idempotency_key_digest),
    KEY agboss_root_execution_queue_claims (status, queued_at, execution_id),
    KEY agboss_root_execution_queue_thread (tenant_id, thread_id, status),
    KEY agboss_root_execution_queue_experiment (experiment_id, status),
    KEY agboss_root_execution_queue_ended (ended_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
