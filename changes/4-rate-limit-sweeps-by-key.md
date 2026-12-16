---
section: Fixed
issue: 4
---

**A rate limit's count of one key no longer waits for another key's** (agbossjs/mysql#4): `acquire` swept the key's expired slots by `DELETE … WHERE slot_key = ? AND expires_at <= ?` and `addToWindow` forgot the buckets that left the window by `DELETE … WHERE window_key = ? AND counted_at <= ?`. On MySQL 8.4 such a locking range locks the row past its end — the key's first valid slot or bucket, or, when the key has none, the next key's first row — and a range that is most of the table is a scan of it: with as few as three expired slots, the sweep of one key waited for another key's slot an `acquire`, `renew` or `release` of another instance held, and failed with `ER_LOCK_WAIT_TIMEOUT` (1205) past the lock wait. Now the key's expired slots and old buckets are read without a lock (the key's row lock keeps its writers out) and each is removed by its whole primary key, a slot only while it is still expired. Which slots and buckets go is unchanged. No migration.
