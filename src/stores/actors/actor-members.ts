import type { ActorAnonymisation, ActorKeyring } from "@agboss/core";
import { z } from "zod";
import type { MySqlConnection } from "../../connection/mysql-connection.js";
import { rowsOf } from "../../connection/query.js";
import { Flag } from "../rows.js";
import type { ActorTable } from "./actor-tables.js";
import { anonymisedActor, BY_ACTOR } from "./anonymise.js";

/** The actor members of the stores that name actors (agbossjs/agboss#1471), over their connection: bound once, as members of each store. */

type Connection = () => MySqlConnection;

/** `bindActorKeyring` of a store: the key its write guard works under, the one of the pool every store of it shares. */
export const bindingKeyring =
  (connection: Connection) =>
  (keyring: ActorKeyring | undefined): void => {
    connection().pool.actors.keyring = keyring;
  };

/** `anonymiseActor` of a store over its tables. */
export const anonymising =
  (connection: Connection, tables: readonly ActorTable[]) =>
  (request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> =>
    anonymisedActor(connection().pool, tables, request);

const OpenPause = z.object({ pause_id: z.string(), is_sole: Flag });

/**
 * The pending pauses assigned to the actor, found by the `actor_ids` index: whether it is the one assignee (nobody else may
 * answer the pause). `assignees` is the record's assignee list as a JSON array, mirrored by the store.
 */
const OPEN_PAUSES = `SELECT pause_id, COALESCE(JSON_LENGTH(assignees) = 1, 0) AS is_sole
  FROM agboss_pauses ${BY_ACTOR}
  WHERE tenant_id = ? AND status = 'pending' AND ? MEMBER OF (actor_ids) AND ? MEMBER OF (assignees)
  ORDER BY seq`;

/** `openPausesOf` of the pause store. */
export const openingPauses =
  (connection: Connection) =>
  async (
    tenantId: string,
    actorId: string,
  ): Promise<readonly { readonly pauseId: string; readonly isSoleAssignee: boolean }[]> => {
    const rows = await rowsOf(connection().pool, OPEN_PAUSES, [tenantId, actorId, actorId]);
    return rows.map((row) => {
      const found = OpenPause.parse(row);
      return { pauseId: found.pause_id, isSoleAssignee: found.is_sole };
    });
  };
