/**
 * Seams of the lock tests (agbossjs/agboss#1302): a fenced write's work held open until the test
 * lets it go, and the moment the work was entered — no timer decides that a statement waits (the
 * test then looks at `performance_schema.data_lock_waits`).
 */
export interface HeldWork {
  /** Settles once the work is inside its transaction. */
  readonly entered: Promise<void>;
  /** The work: enters, then waits for `release()`, then answers a receipt. */
  readonly work: () => Promise<{ readonly receipt: string }>;
  readonly release: () => void;
}

export function heldWork(receipt = "r1"): HeldWork {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let enter = (): void => undefined;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return {
    entered,
    release,
    work: async () => {
      enter();
      await released;
      return { receipt };
    },
  };
}
