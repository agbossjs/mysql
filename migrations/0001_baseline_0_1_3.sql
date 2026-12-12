-- The baseline schema of @agboss/mysql (agbossjs/mysql#2, #3): every table of the 0.1.2 store contracts on MySQL
-- 8.0.22+ / 8.4 LTS, InnoDB. No 0.1.1 table (no agboss_turn_scores, no agboss_config_versions).
-- Every statement is IF NOT EXISTS, so it is written to rerun; MySQL commits each DDL statement on its own.
--
-- The conventions, the same in every table:
-- * text compares by code point and never pads (utf8mb4_0900_bin: 'a' and 'a ' are two keys, 'run_a' and 'run_A'
--   too); a key is a VARCHAR whose width fits InnoDB's 3072-byte index limit (4 bytes a character), refused by the
--   strict sql_mode when longer, never cut;
-- * a key with no bound (a lease scope, a step's idempotency key, a nested thread or checkpoint namespace) is kept
--   whole as text and found by a STORED SHA-256 of itself (`<column>_hash`), the text compared too;
-- * every time is BIGINT epoch milliseconds, UTC; every flag TINYINT(1); every JSON payload LONGTEXT holding the
--   text JSON.stringify wrote (MySQL's JSON type reorders keys), read back by the core's depth-guarded parser;
-- * a partial index of PostgreSQL is an index over a STORED generated column that is NULL outside the subset;
-- * the six tables that name actors (agbossjs/agboss#1471, decision 118) keep the ids a row names in `actor_ids`, a
--   JSON array written with the row by the store's write guard, found by the multi-valued index `idx_actor_ids`
--   (`FORCE INDEX (idx_actor_ids) … tenant_id = ? AND ? MEMBER OF (actor_ids)`); an id longer than 255 characters is
--   refused with its write. The index is the array alone, never (tenant_id, array): a row whose array is empty has no
--   entry in a multi-valued index, and the optimizer would read a tenant's rows by its prefix and miss them;
-- * the tables' prefix (MySqlDriver tablePrefix) is applied to every `agboss_` name when the file runs.

-- ----------------------------------------------------------------------------------------------------------------
-- Leases, tree fences, execution ids, the status history, erasure jobs (the lease store)
-- ----------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agboss_execution_leases (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    holder_instance_id VARCHAR(255) NOT NULL,
    token INT NOT NULL,
    expires_at BIGINT NOT NULL,
    released TINYINT(1) NOT NULL,
    yielded TINYINT(1) NOT NULL DEFAULT 0,
    superseded TINYINT(1) NOT NULL DEFAULT 0,
    finished TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, root_execution_id),
    CONSTRAINT agboss_execution_leases_token_check CHECK (token >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The fence of a tree (agbossjs/agboss#1336, #1458, #1471; the global lock order of agbossjs/postgres#92): one row per
-- tree, keyed by its ROOT, with every mark a fenced write reads. Lock order of every transaction that takes more than
-- one: the child's lease row, agboss_fenced_effect_marks, this row, then the thread's lock (agboss_thread_locks); the
-- root lease's token is read by a plain unlocked SELECT, never locked from here.
CREATE TABLE IF NOT EXISTS agboss_tree_fences (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    cancel_requested_at BIGINT NULL,
    stop_requested_at BIGINT NULL,
    stop_mode VARCHAR(16) NULL,
    is_externally_paused TINYINT(1) NOT NULL DEFAULT 0,
    external_pause_reason TEXT NULL,
    external_pause_mode VARCHAR(16) NULL,
    fenced_through_token INT NULL,
    hold_reason TEXT NULL,
    hold_build VARCHAR(255) NULL,
    held_at BIGINT NULL,
    lift_at BIGINT NULL,
    hold_epoch INT NOT NULL DEFAULT 0,
    owner_id VARCHAR(255) NULL,
    thread_id VARCHAR(255) NULL,
    erased_at BIGINT NULL,
    is_held TINYINT(1) AS (hold_reason IS NOT NULL) STORED,
    PRIMARY KEY (tenant_id, root_execution_id),
    KEY agboss_tree_fences_held (is_held, tenant_id, root_execution_id),
    KEY agboss_tree_fences_by_owner (tenant_id, owner_id, root_execution_id),
    KEY agboss_tree_fences_by_thread (tenant_id, thread_id, root_execution_id),
    CONSTRAINT agboss_tree_fences_stop_mode_check CHECK (stop_mode IS NULL OR stop_mode IN ('after-step', 'immediate')),
    CONSTRAINT agboss_tree_fences_pause_mode_check CHECK (external_pause_mode IS NULL OR external_pause_mode IN ('after-step', 'immediate')),
    CONSTRAINT agboss_tree_fences_hold_check CHECK ((hold_reason IS NULL) = (held_at IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_ids (
    execution_id VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    PRIMARY KEY (execution_id),
    KEY agboss_execution_ids_by_root (tenant_id, root_execution_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_lease_events (
    id BIGINT NOT NULL AUTO_INCREMENT,
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    occurred_at BIGINT NOT NULL,
    record LONGTEXT NOT NULL,
    PRIMARY KEY (id),
    KEY agboss_execution_lease_events_by_occurred_at (occurred_at),
    KEY agboss_execution_lease_events_by_tree (tenant_id, root_execution_id, occurred_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- #1341d: the status history of a thread, one row per change, written in the transaction of the change; `seq` is 1
-- for the thread's first change. Its writers of one thread are ordered by the thread's row of agboss_thread_locks
-- (seeded and locked FOR UPDATE in one INSERT … ON DUPLICATE KEY UPDATE), the last lock of the global order.
CREATE TABLE IF NOT EXISTS agboss_thread_status_transitions (
    tenant_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    seq INT NOT NULL,
    from_status VARCHAR(32) NULL,
    to_status VARCHAR(32) NOT NULL,
    status_trigger VARCHAR(32) NOT NULL,
    reason TEXT NULL,
    actor TEXT NULL,
    lease_token INT NULL,
    at BIGINT NOT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, thread_id, seq),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_thread_locks (
    tenant_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    PRIMARY KEY (tenant_id, thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The erasure of a tenant, an owner, a thread or an actor (agbossjs/agboss#1471, ADR-0037): a durable job per request
-- (one unfinished job per selector: the unique hash is NULL once the job is completed or cancelled) with the runner's
-- epoch and lease, and the block an unfinished scope holds.
CREATE TABLE IF NOT EXISTS agboss_erasure_jobs (
    job_id VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    selector_key TEXT NOT NULL,
    owner_id VARCHAR(255) NULL,
    thread_id VARCHAR(255) NULL,
    actor_hash VARCHAR(255) NULL,
    sealed_actor_id TEXT NULL,
    status VARCHAR(16) NOT NULL,
    options TEXT NOT NULL,
    state LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    epoch INT NOT NULL DEFAULT 0,
    lease_until BIGINT NOT NULL DEFAULT 0,
    is_unfinished TINYINT(1) AS (status NOT IN ('completed', 'cancelled')) STORED,
    unfinished_selector_hash BINARY(32) AS (CASE WHEN status NOT IN ('completed', 'cancelled') THEN UNHEX(SHA2(selector_key, 256)) END) STORED,
    PRIMARY KEY (job_id),
    UNIQUE KEY agboss_erasure_jobs_one_unfinished (unfinished_selector_hash),
    KEY agboss_erasure_jobs_unfinished (is_unfinished, created_at, job_id),
    CONSTRAINT agboss_erasure_jobs_kind_check CHECK (kind IN ('tenant', 'owner', 'thread', 'actor')),
    CONSTRAINT agboss_erasure_jobs_status_check CHECK (status IN ('blocked', 'erasing', 'completed', 'cancelled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_erasure_blocks (
    job_id VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    owner_id VARCHAR(255) NOT NULL DEFAULT '',
    thread_id VARCHAR(255) NOT NULL DEFAULT '',
    PRIMARY KEY (job_id),
    KEY agboss_erasure_blocks_by_tenant (tenant_id, kind),
    CONSTRAINT agboss_erasure_blocks_job_fkey FOREIGN KEY (job_id) REFERENCES agboss_erasure_jobs (job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The tenant's erasure lock: shared by a claim of an execution id, exclusive by an erasure opening (PostgreSQL's
-- advisory transaction lock; MySQL's GET_LOCK is a session's, so the lock is a row, seeded when there is none).
CREATE TABLE IF NOT EXISTS agboss_erasure_tenant_locks (
    tenant_id VARCHAR(255) NOT NULL,
    PRIMARY KEY (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The anonymised actors of a tenant (agbossjs/agboss#1471, decisions 61, 70, 118): by the one-way lookup hash, never by
-- the id; the pseudonym every write of that actor is rewritten to, whether its organisation goes too, and the key checks
-- (a JSON array) of every key the writer held.
CREATE TABLE IF NOT EXISTS agboss_actor_rewrites (
    tenant_id VARCHAR(255) NOT NULL,
    lookup_hash VARCHAR(255) NOT NULL,
    pseudonym VARCHAR(255) NOT NULL,
    anonymise_org_id TINYINT(1) NOT NULL,
    key_checks LONGTEXT NOT NULL,
    PRIMARY KEY (tenant_id, lookup_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The tenant's actor lock (agbossjs/mysql#3; PostgreSQL's advisory transaction lock): every write of an actor-bearing
-- row holds the tenant's row FOR SHARE while it reads agboss_actor_rewrites and maps its actors; an anonymisation
-- records its rewrite holding it FOR UPDATE NOWAIT — retried, never queued — so it is got only once every write that
-- read the rewrites before it has ended. Seeded when there is none.
CREATE TABLE IF NOT EXISTS agboss_actor_locks (
    tenant_id VARCHAR(255) NOT NULL,
    PRIMARY KEY (tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- ----------------------------------------------------------------------------------------------------------------
-- Fenced effects and outbound calls (the fencing stores)
-- ----------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_marks (
    scope_key TEXT NOT NULL,
    scope_hash BINARY(32) AS (UNHEX(SHA2(scope_key, 256))) STORED NOT NULL,
    highest_token INT NOT NULL,
    stored_at BIGINT NOT NULL,
    expires_at BIGINT NULL,
    PRIMARY KEY (scope_hash),
    KEY agboss_fenced_effect_marks_by_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_results (
    scope_key TEXT NOT NULL,
    scope_hash BINARY(32) AS (UNHEX(SHA2(scope_key, 256))) STORED NOT NULL,
    idempotency_key TEXT NOT NULL,
    idempotency_hash BINARY(32) AS (UNHEX(SHA2(idempotency_key, 256))) STORED NOT NULL,
    name VARCHAR(255) NOT NULL,
    token INT NOT NULL,
    stored_at BIGINT NOT NULL,
    result LONGTEXT NULL,
    expires_at BIGINT NULL,
    tenant_id VARCHAR(255) NULL,
    root_execution_id VARCHAR(255) NULL,
    owner_id VARCHAR(255) NULL,
    thread_id VARCHAR(255) NULL,
    erased TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_hash, idempotency_hash, name),
    KEY agboss_fenced_effect_results_by_root (tenant_id, root_execution_id),
    KEY agboss_fenced_effect_results_by_owner (tenant_id, owner_id),
    KEY agboss_fenced_effect_results_by_thread (tenant_id, thread_id),
    KEY agboss_fenced_effect_results_by_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_fenced_effect_business_results (
    tenant_id VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    business_key VARCHAR(200) NOT NULL,
    token INT NOT NULL,
    stored_at BIGINT NOT NULL,
    result LONGTEXT NULL,
    fingerprint VARCHAR(255) NULL,
    origin LONGTEXT NULL,
    expires_at BIGINT NULL,
    root_execution_id VARCHAR(255) NULL,
    owner_id VARCHAR(255) NULL,
    thread_id VARCHAR(255) NULL,
    erased TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, name, business_key),
    KEY agboss_fenced_effect_business_results_by_root (tenant_id, root_execution_id),
    KEY agboss_fenced_effect_business_results_by_owner (tenant_id, owner_id),
    KEY agboss_fenced_effect_business_results_by_thread (tenant_id, thread_id),
    KEY agboss_fenced_effect_business_results_by_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The lock of a business key's writers (agbossjs/agboss#508): its key is one for every scope of the tenant, so no lease
-- row serializes them; PostgreSQL takes an advisory transaction lock on the key's identity, MySQL this row — seeded and
-- locked exclusively by one INSERT … ON DUPLICATE KEY UPDATE, after the key's lease row and mark (the global order).
CREATE TABLE IF NOT EXISTS agboss_fenced_effect_business_locks (
    tenant_id VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    business_key VARCHAR(200) NOT NULL,
    PRIMARY KEY (tenant_id, name, business_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- An outbound call's intent (agbossjs/agboss#508): one per business key when it has one, else one per step key (the
-- unique `step_key_hash` is NULL under a business key, so the two uniquenesses never meet).
CREATE TABLE IF NOT EXISTS agboss_outbound_calls (
    id BIGINT NOT NULL AUTO_INCREMENT,
    scope_key TEXT NOT NULL,
    scope_hash BINARY(32) AS (UNHEX(SHA2(scope_key, 256))) STORED NOT NULL,
    idempotency_key TEXT NOT NULL,
    idempotency_hash BINARY(32) AS (UNHEX(SHA2(idempotency_key, 256))) STORED NOT NULL,
    name VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    business_key VARCHAR(200) NULL,
    status VARCHAR(32) NOT NULL,
    attempt INT NOT NULL,
    attempt_owner VARCHAR(255) NOT NULL,
    expires_at BIGINT NULL,
    record LONGTEXT NOT NULL,
    owner_id VARCHAR(255) NULL,
    thread_id VARCHAR(255) NULL,
    erased TINYINT(1) NOT NULL DEFAULT 0,
    step_key_hash BINARY(32) AS (CASE WHEN business_key IS NULL THEN UNHEX(SHA2(CONCAT(CHAR_LENGTH(scope_key), ':', scope_key, CHAR_LENGTH(idempotency_key), ':', idempotency_key, ':', name), 256)) END) STORED,
    PRIMARY KEY (id),
    UNIQUE KEY agboss_outbound_calls_by_business_key (tenant_id, name, business_key),
    UNIQUE KEY agboss_outbound_calls_by_step (step_key_hash),
    KEY agboss_outbound_calls_by_step_key (scope_hash, idempotency_hash, name),
    KEY agboss_outbound_calls_by_expiry (expires_at),
    KEY agboss_outbound_calls_by_status (tenant_id, status, id),
    KEY agboss_outbound_calls_by_tree (tenant_id, root_execution_id, id),
    KEY agboss_outbound_calls_by_owner (tenant_id, owner_id),
    KEY agboss_outbound_calls_by_thread (tenant_id, thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- ----------------------------------------------------------------------------------------------------------------
-- Execution trees, records, threads, summaries, history, audit log, builds (the durable stores)
-- ----------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agboss_execution_tree_keys (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    tree_key VARCHAR(255) NOT NULL,
    value LONGTEXT NOT NULL,
    PRIMARY KEY (tenant_id, root_execution_id, tree_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_threads (
    tenant_id VARCHAR(255) NOT NULL,
    id VARCHAR(255) NOT NULL,
    workflow VARCHAR(255) NOT NULL,
    owner VARCHAR(255) NULL,
    created_at BIGINT NOT NULL,
    last_active_at BIGINT NOT NULL,
    is_swept TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, id),
    KEY agboss_threads_by_owner (tenant_id, owner, id),
    KEY agboss_threads_idle (workflow, is_swept, last_active_at, tenant_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_records (
    seq BIGINT NOT NULL AUTO_INCREMENT,
    id VARCHAR(255) NOT NULL,
    run_id VARCHAR(255) NULL,
    tenant_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    workflow VARCHAR(255) NOT NULL,
    created_at BIGINT NOT NULL,
    task LONGTEXT NOT NULL,
    reply_with LONGTEXT NOT NULL,
    status VARCHAR(32) NOT NULL,
    stop_reason TEXT NOT NULL,
    route LONGTEXT NOT NULL,
    steps LONGTEXT NOT NULL,
    cost_usd DOUBLE NOT NULL,
    prompt_version VARCHAR(255) NOT NULL,
    model_version VARCHAR(255) NOT NULL,
    replay_of VARCHAR(255) NULL,
    config_version VARCHAR(255) NULL,
    config_hash VARCHAR(255) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY agboss_execution_records_seq_key (seq),
    KEY agboss_execution_records_by_run (tenant_id, run_id),
    KEY agboss_execution_records_by_thread_run (tenant_id, thread_id, run_id),
    KEY agboss_execution_records_by_status (status, seq),
    KEY agboss_execution_records_by_thread (tenant_id, thread_id, seq),
    KEY agboss_execution_records_by_version (workflow, prompt_version, seq),
    CONSTRAINT agboss_execution_records_thread_fkey FOREIGN KEY (tenant_id, thread_id) REFERENCES agboss_threads (tenant_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_summaries (
    id VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    workflow VARCHAR(255) NOT NULL,
    memory VARCHAR(255) NOT NULL,
    from_record_id VARCHAR(255) NOT NULL,
    to_record_id VARCHAR(255) NOT NULL,
    from_seq BIGINT NOT NULL,
    to_seq BIGINT NOT NULL,
    turns INT NOT NULL,
    text LONGTEXT NOT NULL,
    cost_usd DOUBLE NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY agboss_execution_summaries_by_memory (tenant_id, thread_id, memory, to_seq),
    CONSTRAINT agboss_execution_summaries_thread_fkey FOREIGN KEY (tenant_id, thread_id) REFERENCES agboss_threads (tenant_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The kept root executions (agbossjs/agboss#1030, #865). The record is the JSON text; the columns beside it are what
-- the history is found, ordered and paged by: (started_at, tenant_id, execution_id) by code point, never an OFFSET.
-- feedback_count and anomaly_count mirror the record's arrays; payload_compacted mirrors the record's flag; started_at
-- never changes after the first save. A route has no bound: it is found by its hash.
CREATE TABLE IF NOT EXISTS agboss_execution_history (
    tenant_id VARCHAR(255) NOT NULL,
    execution_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    started_at BIGINT NOT NULL,
    ended_at BIGINT NULL,
    workflow VARCHAR(255) NOT NULL,
    route TEXT NOT NULL,
    route_hash BINARY(32) AS (UNHEX(SHA2(route, 256))) STORED NOT NULL,
    status VARCHAR(32) NOT NULL,
    feedback_count INT NOT NULL DEFAULT 0,
    anomaly_count INT NOT NULL DEFAULT 0,
    payload_compacted TINYINT(1) NOT NULL DEFAULT 0,
    record LONGTEXT NOT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, execution_id),
    KEY agboss_execution_history_by_ended_at (ended_at),
    KEY agboss_execution_history_compactable (payload_compacted, ended_at, tenant_id, execution_id),
    KEY agboss_execution_history_by_execution_id (execution_id),
    KEY agboss_execution_history_keyset (started_at, tenant_id, execution_id),
    KEY agboss_execution_history_by_tenant_keyset (tenant_id, started_at, execution_id),
    KEY agboss_execution_history_by_workflow_keyset (workflow, started_at, tenant_id, execution_id),
    KEY agboss_execution_history_by_route_keyset (route_hash, started_at, tenant_id, execution_id),
    KEY agboss_execution_history_by_status_keyset (status, started_at, tenant_id, execution_id),
    KEY agboss_execution_history_by_thread (tenant_id, thread_id, started_at),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY))),
    CONSTRAINT agboss_execution_history_counts_check CHECK (feedback_count >= 0 AND anomaly_count >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The snapshot and build store (agbossjs/agboss#1465, ADR-0043): a resume snapshot once per (application, hash); the
-- builds with their rank (monotonic per application); one liveness row per instance; the build each root execution
-- started under and was last taken by. Ranks are assigned under the application's row lock.
-- The row an application's rank changes and snapshot sweep lock (seeded and locked by one INSERT … ON DUPLICATE KEY
-- UPDATE): MySQL has no advisory lock that is safe on a pool (GET_LOCK is session-scoped).
CREATE TABLE IF NOT EXISTS agboss_build_locks (
    application_name VARCHAR(255) NOT NULL,
    PRIMARY KEY (application_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_snapshots (
    application_name VARCHAR(255) NOT NULL,
    snapshot_hash VARCHAR(255) NOT NULL,
    snapshot_format_version INT NOT NULL,
    payload_json LONGTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (application_name, snapshot_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_builds (
    application_name VARCHAR(255) NOT NULL,
    build_id VARCHAR(255) NOT NULL,
    snapshot_hash VARCHAR(255) NOT NULL,
    build_sequence INT NOT NULL,
    snapshot_format_version INT NOT NULL,
    registered_at BIGINT NOT NULL,
    workflow_configs LONGTEXT NOT NULL,
    PRIMARY KEY (application_name, build_id),
    UNIQUE KEY agboss_builds_sequence_key (application_name, build_sequence),
    CONSTRAINT agboss_builds_sequence_check CHECK (build_sequence >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_build_instances (
    application_name VARCHAR(255) NOT NULL,
    instance_id VARCHAR(255) NOT NULL,
    build_id VARCHAR(255) NOT NULL,
    snapshot_hash VARCHAR(255) NOT NULL,
    beat_at BIGINT NOT NULL,
    PRIMARY KEY (application_name, instance_id),
    KEY agboss_build_instances_by_beat (application_name, beat_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_execution_builds (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    application_name VARCHAR(255) NOT NULL,
    started_build_id VARCHAR(255) NOT NULL,
    started_snapshot_hash VARCHAR(255) NOT NULL,
    started_build_sequence INT NOT NULL,
    latest_build_id VARCHAR(255) NOT NULL,
    latest_snapshot_hash VARCHAR(255) NOT NULL,
    latest_build_sequence INT NOT NULL,
    unattested_reason TEXT NULL,
    PRIMARY KEY (tenant_id, root_execution_id),
    KEY agboss_execution_builds_latest (application_name, latest_snapshot_hash, latest_build_sequence)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- ----------------------------------------------------------------------------------------------------------------
-- Pauses, their notices and answers, paused runs (the paused-execution store)
-- ----------------------------------------------------------------------------------------------------------------

-- A pause's record is its JSON text, as the core reads it; the columns beside it mirror what the scans read, written
-- from the record by the store in every insert and update: status, resolved_at, expires_at, remind_at, target,
-- channel, external_ref, the six poll columns, and — for the re-send look — asked_at, is_sent and is_reassignment (the
-- record has a reassignedFrom), for the retention reassigned_to. `assignees` is the record's assignee list as a JSON
-- array found by its multi-valued index (`? MEMBER OF (assignees)`: any member of a pool matches); an assignee
-- longer than 255 characters is refused by the strict sql_mode with the pause's write, never cut.
CREATE TABLE IF NOT EXISTS agboss_pauses (
    seq BIGINT NOT NULL AUTO_INCREMENT,
    tenant_id VARCHAR(255) NOT NULL,
    pause_id VARCHAR(255) NOT NULL,
    step_key VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    status VARCHAR(16) NOT NULL,
    resolved_at BIGINT NULL,
    record LONGTEXT NOT NULL,
    expires_at BIGINT NULL,
    remind_at BIGINT NULL,
    target VARCHAR(255) NULL,
    channel VARCHAR(255) NULL,
    external_ref VARCHAR(255) NULL,
    assignees JSON NULL,
    asked_at BIGINT NOT NULL,
    is_sent TINYINT(1) NOT NULL DEFAULT 0,
    is_reassignment TINYINT(1) NOT NULL DEFAULT 0,
    reassigned_to VARCHAR(255) NULL,
    next_poll_at BIGINT NULL,
    poll_claimed_until BIGINT NULL,
    poll_claim_token VARCHAR(255) NULL,
    poll_attempts INT NULL,
    poll_consecutive_failures INT NULL,
    last_polled_at BIGINT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, pause_id),
    UNIQUE KEY agboss_pauses_seq_key (seq),
    UNIQUE KEY agboss_pauses_step_key (tenant_id, root_execution_id, step_key),
    KEY agboss_pauses_by_resolved_at (status, resolved_at),
    KEY agboss_pauses_by_root (tenant_id, root_execution_id, seq),
    KEY agboss_pauses_by_tenant (tenant_id, status, target, seq),
    KEY agboss_pauses_by_status (status, seq),
    KEY agboss_pauses_pending_by_expiry (status, expires_at),
    KEY agboss_pauses_pending_by_poll (status, next_poll_at, tenant_id, pause_id),
    KEY agboss_pauses_pending_by_reminder (status, remind_at),
    KEY agboss_pauses_by_external_ref (external_ref, seq),
    KEY agboss_pauses_by_channel (channel, status, seq),
    KEY agboss_pauses_by_assignee ((CAST(assignees AS CHAR(255) ARRAY))),
    KEY agboss_pauses_reassigned_unsent (status, is_reassignment, is_sent, asked_at, tenant_id, pause_id),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_pause_answers (
    seq BIGINT NOT NULL AUTO_INCREMENT,
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    step_key VARCHAR(255) NOT NULL,
    asked_at VARCHAR(32) NOT NULL,
    record LONGTEXT NOT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, root_execution_id, step_key),
    UNIQUE KEY agboss_pause_answers_seq_key (seq),
    KEY agboss_pause_answers_by_root (tenant_id, root_execution_id, asked_at, seq),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_pause_notices (
    tenant_id VARCHAR(255) NOT NULL,
    pause_id VARCHAR(255) NOT NULL,
    recipient VARCHAR(255) NOT NULL,
    notices LONGTEXT NOT NULL,
    delivered INT NOT NULL,
    attempts INT NOT NULL,
    next_attempt_at BIGINT NOT NULL,
    head_written_at BIGINT NULL,
    is_dead TINYINT(1) NOT NULL,
    problem TEXT NULL,
    claim_token VARCHAR(255) NULL,
    claimed_until BIGINT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, pause_id, recipient),
    KEY agboss_pause_notices_due (is_dead, next_attempt_at),
    KEY agboss_pause_notices_stale (is_dead, head_written_at),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_paused_executions (
    tenant_id VARCHAR(255) NOT NULL,
    thread_id VARCHAR(255) NOT NULL,
    run_id VARCHAR(255) NOT NULL,
    run LONGTEXT NOT NULL,
    workflow_version VARCHAR(255) NOT NULL,
    config_hash VARCHAR(255) NOT NULL,
    paused_at BIGINT NOT NULL,
    actor_ids JSON NOT NULL,
    PRIMARY KEY (tenant_id, thread_id),
    KEY idx_actor_ids ((CAST(actor_ids AS CHAR(255) ARRAY)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- ----------------------------------------------------------------------------------------------------------------
-- The child queue, checkpoints
-- ----------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agboss_child_execution_queue (
    tenant_id VARCHAR(255) NOT NULL,
    execution_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    parent_execution_id VARCHAR(255) NOT NULL,
    root_workflow VARCHAR(255) NOT NULL,
    workflow VARCHAR(255) NOT NULL,
    depth INT NOT NULL,
    status VARCHAR(16) NOT NULL,
    run LONGTEXT NOT NULL,
    queued_at BIGINT NOT NULL,
    instance_id VARCHAR(255) NULL,
    claimed_at BIGINT NULL,
    ended_at BIGINT NULL,
    failure LONGTEXT NULL,
    placement VARCHAR(255) NULL,
    exclude_instance_id VARCHAR(255) NULL,
    build_id VARCHAR(255) NULL,
    snapshot_hash VARCHAR(255) NULL,
    build_sequence INT NULL,
    entry_key VARCHAR(255) NULL,
    PRIMARY KEY (tenant_id, execution_id),
    KEY agboss_child_execution_queue_by_root (tenant_id, root_execution_id),
    KEY agboss_child_execution_queue_claims (status, depth DESC, queued_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- The agent loop's checkpoints and their pending writes (agbossjs/agboss#1471, decision 61): two tables of the
-- package's own. A thread id and a namespace nest without bound: each is kept whole and found by its hash. Every row
-- carries the tree it belongs to. `step` is LangGraph's `metadata.step` (-2: none), so the newest by (step, id) is one
-- index walk.
CREATE TABLE IF NOT EXISTS agboss_checkpoints (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    thread_id TEXT NOT NULL,
    thread_hash BINARY(32) AS (UNHEX(SHA2(thread_id, 256))) STORED NOT NULL,
    checkpoint_ns TEXT NOT NULL,
    ns_hash BINARY(32) AS (UNHEX(SHA2(checkpoint_ns, 256))) STORED NOT NULL,
    checkpoint_id VARCHAR(191) NOT NULL,
    parent_checkpoint_id VARCHAR(191) NULL,
    checkpoint_type VARCHAR(64) NOT NULL,
    checkpoint LONGBLOB NOT NULL,
    metadata_type VARCHAR(64) NOT NULL,
    metadata LONGBLOB NOT NULL,
    step DOUBLE NOT NULL,
    PRIMARY KEY (tenant_id, thread_hash, ns_hash, checkpoint_id),
    KEY agboss_checkpoints_latest_by_step (tenant_id, thread_hash, ns_hash, step DESC, checkpoint_id DESC),
    KEY agboss_checkpoints_by_root (root_execution_id, tenant_id),
    KEY agboss_checkpoints_by_thread (thread_hash, tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_checkpoint_writes (
    tenant_id VARCHAR(255) NOT NULL,
    root_execution_id VARCHAR(255) NOT NULL,
    thread_id TEXT NOT NULL,
    thread_hash BINARY(32) AS (UNHEX(SHA2(thread_id, 256))) STORED NOT NULL,
    checkpoint_ns TEXT NOT NULL,
    ns_hash BINARY(32) AS (UNHEX(SHA2(checkpoint_ns, 256))) STORED NOT NULL,
    checkpoint_id VARCHAR(191) NOT NULL,
    task_id VARCHAR(191) NOT NULL,
    idx INT NOT NULL,
    channel VARCHAR(255) NOT NULL,
    value_type VARCHAR(64) NOT NULL,
    value LONGBLOB NOT NULL,
    PRIMARY KEY (tenant_id, thread_hash, ns_hash, checkpoint_id, task_id, idx),
    KEY agboss_checkpoint_writes_by_root (root_execution_id, tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- ----------------------------------------------------------------------------------------------------------------
-- Budgets, rate limits, mesh requests, A2A
-- ----------------------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agboss_cost_counters (
    budget VARCHAR(128) NOT NULL,
    scope VARCHAR(32) NOT NULL,
    scope_key VARCHAR(512) NOT NULL,
    period VARCHAR(64) NOT NULL,
    spent_usd DOUBLE NOT NULL,
    tokens BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (budget, scope, scope_key, period)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_cost_max_spend (
    budget VARCHAR(128) NOT NULL,
    scope VARCHAR(32) NOT NULL,
    scope_key VARCHAR(512) NOT NULL,
    max_spend_usd DOUBLE NULL,
    max_tokens BIGINT NULL,
    PRIMARY KEY (budget, scope, scope_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- agbossjs/agboss#727, #771: one row per ledger entry (a tallied spend), by the ledgerId of the pass that made it,
-- dated by its madeAt; pruned under agboss_cost_entries_pruned — a save of an entry made before the mark is refused.
CREATE TABLE IF NOT EXISTS agboss_cost_entries (
    ledger_id VARCHAR(255) NOT NULL,
    made_at BIGINT NOT NULL,
    PRIMARY KEY (ledger_id),
    KEY agboss_cost_entries_made_at (made_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_cost_entries_pruned (
    id TINYINT NOT NULL DEFAULT 1,
    pruned_before BIGINT NOT NULL,
    PRIMARY KEY (id),
    CONSTRAINT agboss_cost_entries_pruned_id_check CHECK (id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_rate_limit_keys (
    limit_key VARCHAR(700) NOT NULL,
    PRIMARY KEY (limit_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_rate_limit_pauses (
    pause_key VARCHAR(700) NOT NULL,
    paused_until BIGINT NOT NULL,
    PRIMARY KEY (pause_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_rate_limit_slots (
    slot_id VARCHAR(255) NOT NULL,
    slot_key VARCHAR(700) NOT NULL,
    holder_instance_id VARCHAR(255) NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (slot_id),
    KEY agboss_rate_limit_slots_by_key (slot_key, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_rate_limit_window_buckets (
    window_key VARCHAR(700) NOT NULL,
    counted_at BIGINT NOT NULL,
    amount DOUBLE NOT NULL,
    PRIMARY KEY (window_key, counted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_mesh_requests (
    tenant_id VARCHAR(255) NOT NULL,
    peer VARCHAR(255) NOT NULL,
    idempotency_key TEXT NOT NULL,
    idempotency_hash BINARY(32) AS (UNHEX(SHA2(idempotency_key, 256))) STORED NOT NULL,
    tool VARCHAR(255) NOT NULL,
    request_hash VARCHAR(255) NOT NULL,
    attempt_id VARCHAR(255) NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    locked_until BIGINT NOT NULL,
    response LONGTEXT NULL,
    PRIMARY KEY (tenant_id, peer, idempotency_hash),
    KEY agboss_mesh_requests_by_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_a2a_tasks (
    endpoint VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    task_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NOT NULL,
    context_id VARCHAR(255) NOT NULL,
    skill VARCHAR(255) NOT NULL,
    state VARCHAR(32) NOT NULL,
    status LONGTEXT NOT NULL,
    version INT NOT NULL,
    accepted_at BIGINT NOT NULL,
    status_at BIGINT NOT NULL,
    caller_peer VARCHAR(255) NULL,
    mesh_body_hash VARCHAR(255) NULL,
    PRIMARY KEY (tenant_id, task_id),
    KEY agboss_a2a_tasks_by_owner (tenant_id, owner_id, status_at DESC, task_id DESC),
    KEY agboss_a2a_tasks_by_endpoint (endpoint, state, status_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_a2a_messages (
    endpoint VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NOT NULL,
    message_id VARCHAR(255) NOT NULL,
    request_hash VARCHAR(255) NOT NULL,
    task_id VARCHAR(255) NOT NULL,
    saved_at BIGINT NOT NULL,
    reply LONGTEXT NULL,
    PRIMARY KEY (tenant_id, owner_id, message_id),
    KEY agboss_a2a_messages_by_task (tenant_id, task_id),
    KEY agboss_a2a_messages_by_endpoint (endpoint, task_id, saved_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS agboss_a2a_direct_messages (
    endpoint VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(255) NOT NULL,
    owner_id VARCHAR(255) NOT NULL,
    message_id VARCHAR(255) NOT NULL,
    request_hash VARCHAR(255) NOT NULL,
    skill VARCHAR(255) NOT NULL,
    context_id VARCHAR(255) NOT NULL,
    state VARCHAR(16) NOT NULL,
    attempt_id VARCHAR(255) NOT NULL,
    calls_model TINYINT(1) NOT NULL,
    created_at BIGINT NOT NULL,
    started_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    caller_peer VARCHAR(255) NULL,
    mesh_body_hash VARCHAR(255) NULL,
    reply LONGTEXT NULL,
    completed_at BIGINT NULL,
    PRIMARY KEY (tenant_id, owner_id, message_id),
    KEY agboss_a2a_direct_messages_by_endpoint (endpoint, completed_at),
    KEY agboss_a2a_direct_messages_in_flight (state, expires_at),
    CONSTRAINT agboss_a2a_direct_messages_state_check CHECK (state IN ('in-flight', 'completed')),
    CONSTRAINT agboss_a2a_direct_messages_reply_check CHECK (((reply IS NULL) = (completed_at IS NULL)) AND ((state = 'completed') = (reply IS NOT NULL)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- the pruning mark's seed row: the earliest instant a Date holds means nothing has been pruned yet. A save reads this
-- row FOR SHARE: without it a save finds no mark. Rerunnable.
INSERT IGNORE INTO agboss_cost_entries_pruned (id, pruned_before) VALUES (1, -8640000000000000);
