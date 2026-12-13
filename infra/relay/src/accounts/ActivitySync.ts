import { and, asc, eq, gt, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { RelayActivitySyncEvent, RelayActivitySyncEventInput } from "@t3tools/contracts/relay";

import * as RelayDb from "../db.ts";
import { relayUserActivityEvents, relayUserSettingsSync } from "../persistence/schema.ts";
import { isClearedSettingsPayload, readSettingsClearGeneration } from "./SettingsSync.ts";

export const MAX_ACTIVITY_SYNC_BATCH = 500;
export const DEFAULT_ACTIVITY_SYNC_LIMIT = 500;

export class ActivitySyncConflict extends Schema.TaggedError<ActivitySyncConflict>()(
  "ActivitySyncConflict",
  {
    clearGeneration: Schema.Int,
    cleared: Schema.Boolean,
  },
) {}

export class ActivitySyncBatchTooLarge extends Schema.TaggedError<ActivitySyncBatchTooLarge>()(
  "ActivitySyncBatchTooLarge",
  {
    maxEvents: Schema.Int,
  },
) {}

export class ActivitySyncPersistenceError extends Schema.TaggedError<ActivitySyncPersistenceError>()(
  "ActivitySyncPersistenceError",
  {
    operation: Schema.Literals(["pull", "push", "clear"]),
    cause: Schema.Defect(),
  },
) {}

export class ActivitySync extends Context.Service<
  ActivitySync,
  {
    readonly pull: (input: {
      readonly userId: string;
      readonly afterSeq: number;
      readonly limit: number;
    }) => Effect.Effect<
      {
        readonly events: ReadonlyArray<RelayActivitySyncEvent>;
        readonly nextSeq: number;
        readonly hasMore: boolean;
        readonly totalCount: number;
      },
      ActivitySyncPersistenceError
    >;
    readonly push: (input: {
      readonly userId: string;
      readonly deviceLabel?: string | undefined;
      readonly expectedClearGeneration?: number | null | undefined;
      readonly events: ReadonlyArray<RelayActivitySyncEventInput>;
    }) => Effect.Effect<
      {
        readonly accepted: number;
        readonly latestSeq: number;
      },
      ActivitySyncConflict | ActivitySyncBatchTooLarge | ActivitySyncPersistenceError
    >;
    readonly clear: (input: {
      readonly userId: string;
    }) => Effect.Effect<void, ActivitySyncPersistenceError>;
  }
>()("papilot-relay/accounts/ActivitySync") {}

function trimOptional(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

const isActivitySyncConflict = Schema.is(ActivitySyncConflict);

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;

  const pull: ActivitySync["Service"]["pull"] = Effect.fn("relay.activity_sync.pull")(
    function* ({ userId, afterSeq, limit }) {
      const safeAfterSeq = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
      const safeLimit = Math.max(
        1,
        Math.min(
          MAX_ACTIVITY_SYNC_BATCH,
          Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_ACTIVITY_SYNC_LIMIT,
        ),
      );

      const rows = yield* db
        .select({
          seq: relayUserActivityEvents.seq,
          eventKey: relayUserActivityEvents.eventKey,
          at: relayUserActivityEvents.at,
          kind: relayUserActivityEvents.kind,
          projectId: relayUserActivityEvents.projectId,
          projectName: relayUserActivityEvents.projectName,
          taskId: relayUserActivityEvents.taskId,
          agent: relayUserActivityEvents.agent,
          model: relayUserActivityEvents.model,
          undoneAt: relayUserActivityEvents.undoneAt,
          dataJson: relayUserActivityEvents.dataJson,
          sourceDevice: relayUserActivityEvents.sourceDevice,
          updatedAt: relayUserActivityEvents.updatedAt,
        })
        .from(relayUserActivityEvents)
        .where(
          and(
            eq(relayUserActivityEvents.userId, userId),
            gt(relayUserActivityEvents.seq, safeAfterSeq),
          ),
        )
        .orderBy(asc(relayUserActivityEvents.seq))
        .limit(safeLimit + 1);

      const countRows = yield* db
        .select({ count: sql<number>`count(*)::int` })
        .from(relayUserActivityEvents)
        .where(eq(relayUserActivityEvents.userId, userId));

      const hasMore = rows.length > safeLimit;
      const page = hasMore ? rows.slice(0, safeLimit) : rows;
      const lastSeq = page.length > 0 ? Number(page[page.length - 1]!.seq) : safeAfterSeq;
      const totalCount = Number(countRows[0]?.count ?? 0);

      return {
        events: page.map((row) => ({
          seq: Number(row.seq),
          key: row.eventKey,
          at: Number(row.at),
          kind: row.kind,
          projectId: row.projectId ?? null,
          projectName: row.projectName ?? null,
          taskId: row.taskId ?? null,
          agent: row.agent ?? null,
          model: row.model ?? null,
          undoneAt:
            row.undoneAt === null || row.undoneAt === undefined ? null : Number(row.undoneAt),
          data: row.dataJson,
          sourceDevice: row.sourceDevice ?? null,
          updatedAt: row.updatedAt,
        })),
        nextSeq: lastSeq,
        hasMore,
        totalCount,
      };
    },
    Effect.mapError((cause) => new ActivitySyncPersistenceError({ operation: "pull", cause })),
  );

  const push: ActivitySync["Service"]["push"] = Effect.fn("relay.activity_sync.push")(function* ({
    userId,
    deviceLabel,
    expectedClearGeneration,
    events,
  }) {
    if (events.length > MAX_ACTIVITY_SYNC_BATCH) {
      return yield* new ActivitySyncBatchTooLarge({ maxEvents: MAX_ACTIVITY_SYNC_BATCH });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const sourceDevice = trimOptional(deviceLabel, 128);

    // Deduplicate within batch so Postgres ON CONFLICT never hits the same key twice in one INSERT.
    const deduped = new Map<string, RelayActivitySyncEventInput>();
    for (const event of events) {
      const key = event.key.trim().slice(0, 255);
      if (!key) continue;
      deduped.set(key, event);
    }

    const values = [...deduped.entries()].map(([eventKey, event]) => ({
      userId,
      eventKey,
      at: Math.round(Number.isFinite(event.at) ? event.at : 0),
      kind: event.kind.trim().slice(0, 64),
      projectId: trimOptional(event.projectId, 191),
      projectName: trimOptional(event.projectName, 255),
      taskId: trimOptional(event.taskId, 191),
      agent: trimOptional(event.agent, 64),
      model: trimOptional(event.model, 191),
      undoneAt:
        event.undoneAt === null || event.undoneAt === undefined || !Number.isFinite(event.undoneAt)
          ? null
          : Math.round(event.undoneAt),
      dataJson: event.data,
      sourceDevice,
      updatedAt: now,
    }));

    const write = Effect.gen(function* () {
      // Share the per-user sync advisory lock with SettingsSync so clear tombstones and
      // concurrent activity uploads serialize cleanly in Postgres.
      yield* db.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`user-sync:${userId}`}, 0))`,
      );
      // Always enforce the clear tombstone / generation boundary inside the transaction,
      // including legacy clients that omit expectedClearGeneration once any clear has occurred.
      const settingsRows = yield* db
        .select({ payloadJson: relayUserSettingsSync.payloadJson })
        .from(relayUserSettingsSync)
        .where(eq(relayUserSettingsSync.userId, userId))
        .limit(1);
      const settingsPayload = settingsRows[0]?.payloadJson;
      const currentClearGen = readSettingsClearGeneration(settingsPayload);
      const cleared = isClearedSettingsPayload(settingsPayload);
      const expectedGen =
        expectedClearGeneration !== undefined && expectedClearGeneration !== null
          ? expectedClearGeneration
          : 0;
      if (cleared || expectedGen !== currentClearGen) {
        return yield* new ActivitySyncConflict({ clearGeneration: currentClearGen, cleared });
      }
      if (values.length > 0) {
        yield* db
          .insert(relayUserActivityEvents)
          .values(values)
          .onConflictDoUpdate({
            target: [relayUserActivityEvents.userId, relayUserActivityEvents.eventKey],
            set: {
              seq: sql`nextval(pg_get_serial_sequence('relay_user_activity_events', 'seq'))`,
              at: sql`excluded.at`,
              kind: sql`excluded.kind`,
              projectId: sql`excluded.project_id`,
              projectName: sql`COALESCE(excluded.project_name, ${relayUserActivityEvents.projectName})`,
              taskId: sql`excluded.task_id`,
              agent: sql`COALESCE(excluded.agent, ${relayUserActivityEvents.agent})`,
              model: sql`COALESCE(excluded.model, ${relayUserActivityEvents.model})`,
              undoneAt: sql`excluded.undone_at`,
              dataJson: sql`excluded.data_json`,
              sourceDevice: sql`COALESCE(excluded.source_device, ${relayUserActivityEvents.sourceDevice})`,
              updatedAt: sql`excluded.updated_at`,
            },
            setWhere: sql`${relayUserActivityEvents.at} IS DISTINCT FROM excluded.at
              OR ${relayUserActivityEvents.undoneAt} IS DISTINCT FROM excluded.undone_at
              OR ${relayUserActivityEvents.dataJson} IS DISTINCT FROM excluded.data_json
              OR (excluded.project_name IS NOT NULL AND ${relayUserActivityEvents.projectName} IS DISTINCT FROM excluded.project_name)
              OR (excluded.agent IS NOT NULL AND ${relayUserActivityEvents.agent} IS DISTINCT FROM excluded.agent)
              OR (excluded.model IS NOT NULL AND ${relayUserActivityEvents.model} IS DISTINCT FROM excluded.model)`,
          });
      }

      const maxRows = yield* db
        .select({ maxSeq: sql<number>`COALESCE(MAX(${relayUserActivityEvents.seq}), 0)::bigint` })
        .from(relayUserActivityEvents)
        .where(eq(relayUserActivityEvents.userId, userId));

      return {
        accepted: values.length,
        latestSeq: Number(maxRows[0]?.maxSeq ?? 0),
      };
    });

    return yield* transactions
      .withTransaction(write)
      .pipe(
        Effect.mapError((cause) =>
          isActivitySyncConflict(cause)
            ? cause
            : new ActivitySyncPersistenceError({ operation: "push", cause }),
        ),
      );
  });

  const clear: ActivitySync["Service"]["clear"] = Effect.fn("relay.activity_sync.clear")(
    function* ({ userId }) {
      const clearTx = Effect.gen(function* () {
        yield* db.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`user-sync:${userId}`}, 0))`,
        );
        yield* db.delete(relayUserActivityEvents).where(eq(relayUserActivityEvents.userId, userId));
      });
      yield* transactions.withTransaction(clearTx);
    },
    Effect.mapError((cause) => new ActivitySyncPersistenceError({ operation: "clear", cause })),
  );

  return ActivitySync.of({ pull, push, clear });
});

export const layer = Layer.effect(ActivitySync, make);
