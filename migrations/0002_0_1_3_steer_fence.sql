-- The 0.1.3 contracts of @agboss/core (agbossjs/agboss#1529, #1520): applied by `agboss migrate db` (or
-- `agboss-mysql migrate`) after 0001_baseline_0_1_3. Both changes are additive: a row written before reads unchanged.
--
-- MySQL has no ADD COLUMN IF NOT EXISTS nor CREATE INDEX IF NOT EXISTS, and a migration left `applying` (an
-- interrupted run) is applied again: each change is asked of information_schema first and run only when it is not
-- there yet, so the file reruns. The statements run in order on the run's one connection (its session variables stay).

-- An operator's pending directive on the tree's fence row (agbossjs/agboss#1529, `app.steer`): the JSON text of the
-- directive, no actor; NULL while the tree has none, cleared by phase 2 of an erasure (a payload of the data map).
SET @steer_column = (SELECT IF(COUNT(*) = 0,
    'ALTER TABLE agboss_tree_fences ADD COLUMN pending_steer LONGTEXT NULL',
    'DO 0')
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'agboss_tree_fences' AND column_name = 'pending_steer');
PREPARE steer_column FROM @steer_column;
EXECUTE steer_column;
DEALLOCATE PREPARE steer_column;

-- A pause found by its id across tenants (agbossjs/agboss#1520, `PauseFilter.pauseId`): the one lookup a channel
-- transport makes to learn a pause's tenant from the id its button or comment carries — an index, never a scan.
SET @pause_id_index = (SELECT IF(COUNT(*) = 0,
    'CREATE INDEX agboss_pauses_by_pause_id ON agboss_pauses (pause_id, seq)',
    'DO 0')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'agboss_pauses' AND index_name = 'agboss_pauses_by_pause_id');
PREPARE pause_id_index FROM @pause_id_index;
EXECUTE pause_id_index;
DEALLOCATE PREPARE pause_id_index;
