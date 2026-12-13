import type { PauseActor, PauseRecord } from "@agboss/core";
import {
  claimPollChange,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
  type PauseAnswer,
  type PauseRecipients,
  type PollSchedule,
} from "@agboss/core/stores";
import type { MySqlPool } from "../../connection/pool.js";
import { transitioned } from "./pause-transition.js";

/**
 * The poll of a pause its channel sent (agbossjs/agboss#1492, decision 72): each change is the
 * core's pure rule (`pause-poll-transitions.ts`, the one every store reads) planned over the pause
 * row-locked and read, then written over the status it was read at with its notices — one
 * compare-and-set in one `READ COMMITTED` transaction (`transitioned`). Of two instances reading
 * one pause as due exactly one claims it (the second reads the claim the first wrote); only the
 * holder of the claim's token reschedules, releases or answers — a look that stalled past its claim
 * finds the token no longer its own and writes nothing. The poll columns are written with the
 * record, so every close that dropped the poll from the record drops them.
 */
export class PausePollChanges {
  constructor(private readonly pool: MySqlPool) {}

  /** The poll claimed for `claimToken` until `claimUntil`, only while due at `now`; the claimed pause. */
  claim(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return transitioned(this.pool, { tenantId, pauseId }, (pause) =>
      claimPollChange(pause, now, { token: claimToken, until: claimUntil }),
    );
  }

  /** The next poll scheduled and the claim given back, for the holder of `claimToken`. */
  async reschedule(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    const scheduled = await transitioned(this.pool, { tenantId, pauseId }, (pause) =>
      reschedulePollChange(pause, claimToken, schedule),
    );
    return scheduled !== undefined;
  }

  /** The claim given back with nothing else changed, for the holder of `claimToken`. */
  async release(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    const released = await transitioned(this.pool, { tenantId, pauseId }, (pause) =>
      releasePollChange(pause, claimToken),
    );
    return released !== undefined;
  }

  /**
   * `Pending → Resolved` with the answer the poll found, for the holder of `claimToken`, before the
   * deadline; `actor` who answered (agbossjs/agboss#1520), kept through the actor write guard and in
   * the row's `actor_ids` (`transitioned`).
   */
  resolve(
    key: { readonly tenantId: string; readonly pauseId: string },
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    poll: { readonly claimToken: string; readonly actor?: PauseActor | undefined },
  ): Promise<PauseRecord | undefined> {
    return transitioned(this.pool, key, (pause) =>
      resolveOnPollChange(pause, poll.claimToken, answer, at, recipients, poll.actor),
    );
  }
}
