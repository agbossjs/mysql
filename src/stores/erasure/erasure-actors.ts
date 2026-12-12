import { ActorKeyMismatchError } from "@agboss/core/stores";
import type { ActorRewriteRecord, ErasureOpen } from "@agboss/core";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Flag, jsonOf, valueOfJson } from "../rows.js";

/**
 * The rewrite table of the anonymised actors of a tenant (agbossjs/agboss#1471): the rewrite an actor
 * request records, the one a write is replaced with, and the refusal of a key ring that reads none.
 * The write guard that holds the tenant's actor lock around every write of an actor-bearing row is
 * agbossjs/mysql#3's.
 */

const RewriteRow = z.object({
  lookup_hash: z.string(),
  pseudonym: z.string(),
  anonymise_org_id: Flag,
  key_checks: z.string(),
});

const KeyChecks = z.array(z.string());

const keyChecksOf = (text: string, ids: Readonly<Record<string, string>>): readonly string[] =>
  KeyChecks.parse(valueOfJson("actor rewrite key checks", text, ids));

/** An `IN (?, …)` list of `count` placeholders (at least one). */
const placeholders = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** The rewrite of an actor of a tenant under one of the lookup hashes: the first hash's row first. */
export async function actorRewriteById(
  database: Queryable,
  tenantId: string,
  lookupHashes: readonly string[],
): Promise<ActorRewriteRecord | undefined> {
  if (lookupHashes.length === 0) return undefined;
  const rows = (
    await rowsOf(
      database,
      `SELECT lookup_hash, pseudonym, anonymise_org_id, key_checks FROM agboss_actor_rewrites
       WHERE tenant_id = ? AND lookup_hash IN (${placeholders(lookupHashes.length)})`,
      [tenantId, ...lookupHashes],
    )
  ).map((row) => RewriteRow.parse(row));
  const found = lookupHashes
    .map((hash) => rows.find((one) => one.lookup_hash === hash))
    .find((one) => one !== undefined);
  return found === undefined
    ? undefined
    : {
        lookupHash: found.lookup_hash,
        pseudonym: found.pseudonym,
        anonymiseOrgId: found.anonymise_org_id,
        keyChecks: keyChecksOf(found.key_checks, { tenantId, lookupHash: found.lookup_hash }),
      };
}

/** The rewrites an actor request carries. */
type Rewrites = NonNullable<ErasureOpen["actor"]>["rewrites"];

/**
 * Records an actor's rewrite under every key the writer holds: a pseudonym once given is kept, the
 * organisation's flag only ever rises, the key checks are the writer's latest.
 */
export async function recordedRewrites(
  client: Queryable,
  tenantId: string,
  rewrites: Rewrites,
): Promise<void> {
  for (const rewrite of rewrites)
    await changesOf(
      client,
      `INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks)
       VALUES (?, ?, ?, ?, ?) AS incoming
       ON DUPLICATE KEY UPDATE
         anonymise_org_id = agboss_actor_rewrites.anonymise_org_id OR incoming.anonymise_org_id,
         key_checks = incoming.key_checks`,
      [
        tenantId,
        rewrite.lookupHash,
        rewrite.pseudonym,
        rewrite.anonymiseOrgId,
        jsonOf(rewrite.keyChecks),
      ],
    );
}

/**
 * Refuses (fail closed, `ActorKeyMismatchError`) a tenant that has a rewrite none of this key ring's
 * keys can read: an actor request opened under a key that matches none would mint a second pseudonym
 * for an actor already anonymised.
 */
export async function assertRewritesReadable(
  client: Queryable,
  tenantId: string,
  keyChecks: readonly string[],
): Promise<void> {
  const rows = await rowsOf(
    client,
    "SELECT lookup_hash, key_checks FROM agboss_actor_rewrites WHERE tenant_id = ?",
    [tenantId],
  );
  const held = new Set(keyChecks);
  for (const row of rows) {
    const parsed = z.object({ lookup_hash: z.string(), key_checks: z.string() }).parse(row);
    const checks = keyChecksOf(parsed.key_checks, { tenantId, lookupHash: parsed.lookup_hash });
    if (!checks.some((check) => held.has(check))) throw new ActorKeyMismatchError();
  }
}
