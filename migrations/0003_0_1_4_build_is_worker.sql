-- agboss:safety online-safe min-reader 2
-- The 0.1.4 contract of @agboss/core's build store (agbossjs/agboss#1614): applied by `agboss migrate db` (or
-- `agboss-mysql migrate`) after 0002_0_1_3_steer_fence. The change is additive and online: ALGORITHM=INSTANT only
-- changes the table's metadata, and a row written before reads unchanged (every instance of 0.1.3 was a worker).
--
-- MySQL has no ADD COLUMN IF NOT EXISTS, and a migration left `applying` (an interrupted run) is applied again: the
-- change is asked of information_schema first and run only when it is not there yet, so the file reruns.

-- Whether the instance runs the background duties (`BuildBeat.isWorker`): an `Api` instance's liveness row keeps its
-- build's snapshot alive but is no live worker — `liveBuilds` counts only the rows with is_worker = 1.
SET @is_worker_column = (SELECT IF(COUNT(*) = 0,
    'ALTER TABLE agboss_build_instances ADD COLUMN is_worker TINYINT(1) NOT NULL DEFAULT 1, ALGORITHM=INSTANT',
    'DO 0')
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'agboss_build_instances' AND column_name = 'is_worker');
PREPARE is_worker_column FROM @is_worker_column;
EXECUTE is_worker_column;
DEALLOCATE PREPARE is_worker_column;
