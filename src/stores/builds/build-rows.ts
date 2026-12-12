import type {
  BuildRef,
  ExecutionBuild,
  LiveBuild,
  RestingCount,
  RestingRoot,
  StoredSnapshot,
} from "@agboss/core";
import { z } from "zod";
import { Whole } from "../rows.js";

/** The rows of the build tables (agbossjs/agboss#1465) as the store reads them: each checked, never trusted. */

const BuildRow = z.object({
  build_id: z.string(),
  snapshot_hash: z.string(),
  build_sequence: Whole,
});

/** The build a row names (`build_id`, `snapshot_hash`, `build_sequence`). */
export const refOfRow = (row: unknown): BuildRef => {
  const parsed = BuildRow.parse(row);
  return {
    buildId: parsed.build_id,
    snapshotHash: parsed.snapshot_hash,
    buildSequence: parsed.build_sequence,
  };
};

const ListedRow = BuildRow.extend({ registered_at: Whole });

/** A listed build: its rank and when it first registered, in ms. */
export const listedOfRow = (row: unknown): BuildRef & { readonly registeredAt: number } => ({
  ...refOfRow(row),
  registeredAt: ListedRow.parse(row).registered_at,
});

const LiveRow = BuildRow.extend({ instances: Whole });

export const liveOfRow = (row: unknown): LiveBuild => ({
  ...refOfRow(row),
  instances: LiveRow.parse(row).instances,
});

const SnapshotRow = z.object({
  snapshot_hash: z.string(),
  snapshot_format_version: Whole,
  payload_json: z.string(),
});

export const snapshotOfRow = (row: unknown): StoredSnapshot => {
  const parsed = SnapshotRow.parse(row);
  return {
    snapshotHash: parsed.snapshot_hash,
    snapshotFormatVersion: parsed.snapshot_format_version,
    payload: parsed.payload_json,
  };
};

const ExecutionRow = z.object({
  application_name: z.string(),
  started_build_id: z.string(),
  started_snapshot_hash: z.string(),
  started_build_sequence: Whole,
  latest_build_id: z.string(),
  latest_snapshot_hash: z.string(),
  latest_build_sequence: Whole,
  unattested_reason: z.string().nullable(),
});

export const executionOfRow = (row: unknown): ExecutionBuild => {
  const parsed = ExecutionRow.parse(row);
  return {
    application: parsed.application_name,
    started: {
      buildId: parsed.started_build_id,
      snapshotHash: parsed.started_snapshot_hash,
      buildSequence: parsed.started_build_sequence,
    },
    latest: {
      buildId: parsed.latest_build_id,
      snapshotHash: parsed.latest_snapshot_hash,
      buildSequence: parsed.latest_build_sequence,
    },
    ...(parsed.unattested_reason === null ? {} : { unattestedReason: parsed.unattested_reason }),
  };
};

const RestingRootRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  latest_build_id: z.string(),
  latest_snapshot_hash: z.string(),
  latest_build_sequence: Whole,
});

export const restingRootOfRow = (row: unknown): RestingRoot => {
  const parsed = RestingRootRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    rootExecutionId: parsed.root_execution_id,
    latest: {
      buildId: parsed.latest_build_id,
      snapshotHash: parsed.latest_snapshot_hash,
      buildSequence: parsed.latest_build_sequence,
    },
  };
};

const CountRow = z.object({
  snapshot_hash: z.string(),
  status: z.enum(["paused", "running"]),
  count: Whole,
});

export const countOfRow = (row: unknown): RestingCount => {
  const parsed = CountRow.parse(row);
  return { snapshotHash: parsed.snapshot_hash, status: parsed.status, count: parsed.count };
};
