import type { ActorKeyring } from "@agboss/core";
import {
  ActorGuard,
  actorIdsOf,
  type ActorGuardKeys,
  type ActorShape,
  type RewriteBook,
  type RewriteRow,
} from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Flag, jsonOf } from "../rows.js";
import { inListOf } from "../erasure/erase-select.js";
import { lockedSharedForActors } from "./actor-locks.js";

/**
 * The actor machinery of one connection (agbossjs/agboss#1471, decisions 61, 118, 122; agbossjs/mysql#3): the key ring
 * the application binds when it starts, the write guard of the six actor-bearing tables and the rewrite table it reads.
 * The pool and every session it lends carry it (`actors`), so a write deep in another store's transaction finds it
 * without a pool in hand. A `Queryable` without it is a test's hand-made one: nothing is guarded there.
 *
 * A write is guarded in its own transaction: it takes the tenant's actor lock SHARED (`actor-locks.ts`), reads the
 * tenant's rewrites (in the same transaction) and maps the value through the core's `ActorGuard`. An anonymisation
 * records its rewrite under the same lock held EXCLUSIVE, by a try-lock it retries: the drain that follows finds every
 * row a write that read the table before the rewrite made; a write that begins later reads the rewrite.
 */
export class MySqlActors {
  /** The key the guard works under; `undefined` until the application binds one (a tenant with rewrites then fails closed). */
  keyring: ActorKeyring | undefined;

  /** `seeder`: where a tenant's lock row is seeded, one autocommit statement (the pool). */
  constructor(readonly seeder: Queryable) {}
}

/** The actor machinery of a pool or a session; `undefined` for a `Queryable` the pool did not make. */
export function actorsOf(database: Queryable): MySqlActors | undefined {
  const found: unknown = Reflect.get(database, "actors");
  return found instanceof MySqlActors ? found : undefined;
}

const FlagsRow = z.object({ has_any: Flag, has_unreadable: Flag });
const RewriteOfRow = z.object({ lookup_hash: z.string(), pseudonym: z.string(), org: Flag });

/**
 * Whether the tenant has any rewrite, and whether one was written under keys none of which this instance holds (its key
 * checks, a JSON array, share none with the ring's).
 */
const FLAGS = `SELECT
    EXISTS (SELECT 1 FROM agboss_actor_rewrites WHERE tenant_id = ?) AS has_any,
    EXISTS (SELECT 1 FROM agboss_actor_rewrites WHERE tenant_id = ?
      AND NOT JSON_OVERLAPS(CAST(key_checks AS JSON), CAST(? AS JSON))) AS has_unreadable`;

/** The rewrites of the hashes a value's ids make, a JSON array (`lookup_hash` is the primary key's second column). */
async function rewritesOf(
  client: Queryable,
  tenantId: string,
  hashes: readonly string[],
): Promise<readonly z.infer<typeof RewriteOfRow>[]> {
  const rows = await rowsOf(
    client,
    `SELECT lookup_hash, pseudonym, anonymise_org_id AS org FROM agboss_actor_rewrites
     WHERE tenant_id = ? AND ${inListOf("lookup_hash")}`,
    [tenantId, jsonOf(hashes)],
  );
  return rows.map((row) => RewriteOfRow.parse(row));
}

/** A value as the guard leaves it, and the actor ids it then names, as `actor_ids` keeps them. */
export interface GuardedActors<TValue> {
  readonly value: TValue;
  readonly ids: readonly string[];
}

/** What a write's values are mapped by: each value by its own shape, with the ids it names. */
export type Guarding = (shape: ActorShape, value: unknown) => GuardedActors<unknown>;

/** The hashes of every id the parts name, under every key the ring holds. */
function hashesOf(
  ring: ActorKeyring | undefined,
  tenantId: string,
  parts: readonly (readonly [ActorShape, unknown])[],
): readonly string[] {
  if (ring === undefined) return [];
  const ids = new Set(parts.flatMap(([shape, value]) => actorIdsOf(shape, value)));
  return [...ids].flatMap((id) => [...ring.lookupHashesOf(tenantId, id)]);
}

/**
 * The write guard of one write: it reads the tenant's rewrites once, for the ids of every part. An anonymised actor never
 * comes back under its id; a tenant whose rewrites this instance cannot read refuses (`ActorKeyMismatchError`), and one
 * with rewrites and no key bound too (`ActorKeyMissingError`) — the core's rules.
 */
export async function guardingOf(
  client: Queryable,
  tenantId: string,
  parts: readonly (readonly [ActorShape, unknown])[],
): Promise<Guarding> {
  const actors = actorsOf(client);
  if (actors === undefined) return (shape, value) => ({ value, ids: actorIdsOf(shape, value) });
  await lockedSharedForActors(client, actors.seeder, tenantId);
  const ring = actors.keyring;
  const flags = FlagsRow.parse(
    await firstRowOf(client, FLAGS, [tenantId, tenantId, jsonOf(ring?.keyChecks() ?? [])]),
  );
  const rewrites = await rewritesOf(client, tenantId, hashesOf(ring, tenantId, parts));
  const guard = new ActorGuard(bookOf(flags, rewrites), (): ActorGuardKeys | undefined => ring);
  return (shape, value) => {
    const guarded = guard.value(tenantId, shape, value);
    return { value: guarded, ids: actorIdsOf(shape, guarded) };
  };
}

/** The one value of a write, guarded. */
export async function guardedValue<TValue>(
  client: Queryable,
  tenantId: string,
  shape: ActorShape,
  value: TValue,
): Promise<GuardedActors<TValue>> {
  const guarded = (await guardingOf(client, tenantId, [[shape, value]]))(shape, value);
  return { value: guarded.value as TValue, ids: guarded.ids };
}

/** The rewrite table's answers, read once, as the guard's synchronous book. */
function bookOf(
  flags: z.infer<typeof FlagsRow>,
  rewrites: readonly z.infer<typeof RewriteOfRow>[],
): RewriteBook {
  return {
    hasAny: () => flags.has_any,
    hasUnreadable: () => flags.has_unreadable,
    rewriteOf(_tenantId, lookupHashes): RewriteRow | undefined {
      // the first hash's row first: the current key's, then the previous one's
      const found = lookupHashes
        .map((hash) => rewrites.find((one) => one.lookup_hash === hash))
        .find((one) => one !== undefined);
      return found === undefined
        ? undefined
        : { pseudonym: found.pseudonym, anonymiseOrgId: found.org };
    },
  };
}
