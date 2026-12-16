---
section: Fixed
issue: 4
---

**An actor's anonymisation locks each row by its whole primary key** (agbossjs/mysql#4): a batch read the rows naming the actor `FOR UPDATE` by `idx_actor_ids` (`tenant_id = ? AND ? MEMBER OF (actor_ids)`, after a cursor for the organisation's pass over the pseudonym). On MySQL 8.4 the read after a cursor is a range of the index, which locks the entry past its end — another tenant's row naming the same id, or the next actor's — and the anonymisation waited for it while another session held it, failing with `ER_LOCK_WAIT_TIMEOUT` (1205). Now a batch's keys are read without a lock and each row is locked by its key while it still names the id, then rewritten; a row that no longer names it is left alone. The drain of the raw id now reads by key as the pseudonym's pass does, past the last key of the batch before, instead of starting over: it ends whatever its batches rewrote, and a batch whose rows all stopped naming the id can no longer make it read the same keys again. Which rows are rewritten and the batches of 200 are unchanged. No migration.
