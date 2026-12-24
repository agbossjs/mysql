-- agboss:safety stop-required min-reader 5
-- The execution stream (agbossjs/agboss#1613): applied by `agboss migrate db` (or `agboss-mysql migrate`) after
-- 0004_0_1_4_root_execution_queue. Two new tables a 0.1.3 build does not know: its erasure does not reach them
-- and reports that it is done, so the instances are stopped. `CREATE TABLE IF NOT EXISTS` makes the file rerunnable.
--
-- A head per tree (the ring buffer's first and last sequence, whether the tree ended, when its stream may go) and its
-- events, the event as JSON text beside the columns it is read and erased by. A stream row carries no actor and no
-- unmasked text: what is written here was masked before it was persisted.
CREATE TABLE IF NOT EXISTS agboss_execution_stream_heads (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NULL,
    first_seq BIGINT NOT NULL,
    last_seq BIGINT NOT NULL,
    is_terminal TINYINT(1) NOT NULL,
    updated_at BIGINT NOT NULL,
    expires_at BIGINT NULL,
    PRIMARY KEY (tenant_id, root_execution_id),
    KEY agboss_execution_stream_heads_expiry (expires_at),
    KEY agboss_execution_stream_heads_thread (tenant_id, thread_id),
    KEY agboss_execution_stream_heads_owner (tenant_id, owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_stream_events (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NULL,
    seq BIGINT NOT NULL,
    execution_id VARCHAR(255) NOT NULL,
    parent_execution_id VARCHAR(255) NULL,
    workflow VARCHAR(255) NOT NULL,
    at VARCHAR(64) NOT NULL,
    event LONGTEXT NOT NULL,
    PRIMARY KEY (tenant_id, root_execution_id, seq),
    KEY agboss_execution_stream_events_thread (tenant_id, thread_id),
    KEY agboss_execution_stream_events_owner (tenant_id, owner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
