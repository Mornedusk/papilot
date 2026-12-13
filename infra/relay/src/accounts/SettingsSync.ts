import { eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import { relayUserActivityEvents, relayUserSettingsSync } from "../persistence/schema.ts";

export const MAX_SETTINGS_SYNC_BYTES = 512 * 1024; // 512 KiB

export interface SettingsSyncSnapshot {
  readonly version: number;
  readonly clearGeneration: number;
  readonly payload: Record<string, unknown> | null;
  readonly updatedAt: string | null;
  readonly updatedByDevice: string | null;
}

export class SettingsSyncConflict extends Schema.TaggedError<SettingsSyncConflict>()(
  "SettingsSyncConflict",
  {
    version: Schema.Int,
    clearGeneration: Schema.Int,
    payload: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    updatedAt: Schema.NullOr(Schema.String),
    updatedByDevice: Schema.NullOr(Schema.String),
  },
) {}

export class SettingsSyncTooLarge extends Schema.TaggedError<SettingsSyncTooLarge>()(
  "SettingsSyncTooLarge",
  {
    maxBytes: Schema.Int,
  },
) {}

export class SettingsSyncPersistenceError extends Schema.TaggedError<SettingsSyncPersistenceError>()(
  "SettingsSyncPersistenceError",
  {
    operation: Schema.Literals(["get", "put", "clear"]),
    cause: Schema.Defect(),
  },
) {}

export class SettingsSync extends Context.Service<
  SettingsSync,
  {
    readonly get: (input: {
      readonly userId: string;
    }) => Effect.Effect<SettingsSyncSnapshot, SettingsSyncPersistenceError>;
    readonly put: (input: {
      readonly userId: string;
      readonly expectedVersion?: number | null | undefined;
      readonly updatedByDevice?: string | undefined;
      readonly payload: Record<string, unknown>;
    }) => Effect.Effect<
      {
        readonly version: number;
        readonly clearGeneration: number;
        readonly updatedAt: string;
        readonly updatedByDevice: string | null;
      },
      SettingsSyncConflict | SettingsSyncTooLarge | SettingsSyncPersistenceError
    >;
    readonly clear: (input: {
      readonly userId: string;
    }) => Effect.Effect<void, SettingsSyncPersistenceError>;
  }
>()("papilot-relay/accounts/SettingsSync") {}

const SettingsSyncJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const encodeSettingsSyncJson = Schema.encodeEffect(SettingsSyncJson);
const isSettingsSyncConflict = Schema.is(SettingsSyncConflict);

function normalizeDeviceLabel(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed.slice(0, 128) : null;
}

export const CLEARED_SENTINEL_KEY = "__papilotCleared";
export const CLEAR_GEN_META_KEY = "__papilotClearGen";

export function isClearedSettingsPayload(payload: Record<string, unknown> | null | undefined): boolean {
  return Boolean(payload && payload[CLEARED_SENTINEL_KEY] === true);
}

export function readSettingsClearGeneration(payload: Record<string, unknown> | null | undefined): number {
  const raw = payload?.[CLEAR_GEN_META_KEY];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

function stripInternalMeta(payload: Record<string, unknown>): Record<string, unknown> {
  const clean = { ...payload };
  delete clean[CLEARED_SENTINEL_KEY];
  delete clean[CLEAR_GEN_META_KEY];
  return clean;
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;

  const get: SettingsSync["Service"]["get"] = Effect.fn("relay.settings_sync.get")(
    function* ({ userId }) {
      const rows = yield* db
        .select({
          version: relayUserSettingsSync.version,
          payloadJson: relayUserSettingsSync.payloadJson,
          updatedAt: relayUserSettingsSync.updatedAt,
          updatedByDevice: relayUserSettingsSync.updatedByDevice,
        })
        .from(relayUserSettingsSync)
        .where(eq(relayUserSettingsSync.userId, userId))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return {
          version: 0,
          clearGeneration: 0,
          payload: null,
          updatedAt: null,
          updatedByDevice: null,
        };
      }
      const clearGeneration = readSettingsClearGeneration(row.payloadJson);
      if (isClearedSettingsPayload(row.payloadJson)) {
        return {
          version: row.version,
          clearGeneration,
          payload: null,
          updatedAt: null,
          updatedByDevice: null,
        };
      }
      return {
        version: row.version,
        clearGeneration,
        payload: stripInternalMeta(row.payloadJson),
        updatedAt: row.updatedAt,
        updatedByDevice: row.updatedByDevice ?? null,
      };
    },
    Effect.mapError((cause) => new SettingsSyncPersistenceError({ operation: "get", cause })),
  );

  const put: SettingsSync["Service"]["put"] = Effect.fn("relay.settings_sync.put")(function* ({
    userId,
    expectedVersion,
    updatedByDevice,
    payload,
  }) {
    const cleanPayload = stripInternalMeta(payload);
    const serialized = yield* encodeSettingsSyncJson(cleanPayload).pipe(
      Effect.mapError((cause) => new SettingsSyncPersistenceError({ operation: "put", cause })),
    );
    const byteLength = new TextEncoder().encode(serialized).byteLength;
    if (byteLength > MAX_SETTINGS_SYNC_BYTES) {
      return yield* new SettingsSyncTooLarge({ maxBytes: MAX_SETTINGS_SYNC_BYTES });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const deviceLabel = normalizeDeviceLabel(updatedByDevice);

    const write = Effect.gen(function* () {
      yield* db.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`user-sync:${userId}`}, 0))`,
      );
      const existingRows = yield* db
        .select({
          version: relayUserSettingsSync.version,
          payloadJson: relayUserSettingsSync.payloadJson,
          updatedAt: relayUserSettingsSync.updatedAt,
          updatedByDevice: relayUserSettingsSync.updatedByDevice,
        })
        .from(relayUserSettingsSync)
        .where(eq(relayUserSettingsSync.userId, userId))
        .limit(1);
      const existing = existingRows[0];
      const currentVersion = existing?.version ?? 0;
      const cleared = isClearedSettingsPayload(existing?.payloadJson);
      const clearGeneration = readSettingsClearGeneration(existing?.payloadJson);

      // Treat omitted or null expectedVersion as 0 so legacy/unconditional requests can never
      // overwrite an existing snapshot or a newer clear tombstone.
      const effectiveExpectedVersion =
        expectedVersion !== undefined && expectedVersion !== null ? expectedVersion : 0;
      if (effectiveExpectedVersion !== currentVersion) {
        return yield* new SettingsSyncConflict({
          version: currentVersion,
          clearGeneration,
          payload: cleared ? null : (existing?.payloadJson ? stripInternalMeta(existing.payloadJson) : null),
          updatedAt: cleared ? null : (existing?.updatedAt ?? null),
          updatedByDevice: cleared ? null : (existing?.updatedByDevice ?? null),
        });
      }

      const nextVersion = currentVersion + 1;
      const storedPayload =
        clearGeneration > 0 ? { ...cleanPayload, [CLEAR_GEN_META_KEY]: clearGeneration } : cleanPayload;
      yield* db
        .insert(relayUserSettingsSync)
        .values({
          userId,
          version: nextVersion,
          payloadJson: storedPayload,
          updatedByDevice: deviceLabel,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: relayUserSettingsSync.userId,
          set: {
            version: nextVersion,
            payloadJson: storedPayload,
            updatedByDevice: deviceLabel,
            updatedAt: now,
          },
        });

      return {
        version: nextVersion,
        clearGeneration,
        updatedAt: now,
        updatedByDevice: deviceLabel,
      };
    });

    return yield* transactions
      .withTransaction(write)
      .pipe(
        Effect.mapError((cause) =>
          isSettingsSyncConflict(cause)
            ? cause
            : new SettingsSyncPersistenceError({ operation: "put", cause }),
        ),
      );
  });

  const clear: SettingsSync["Service"]["clear"] = Effect.fn("relay.settings_sync.clear")(
    function* ({ userId }) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const clearTx = Effect.gen(function* () {
        yield* db.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`user-sync:${userId}`}, 0))`,
        );
        const existingRows = yield* db
          .select({
            version: relayUserSettingsSync.version,
            payloadJson: relayUserSettingsSync.payloadJson,
          })
          .from(relayUserSettingsSync)
          .where(eq(relayUserSettingsSync.userId, userId))
          .limit(1);
        const existing = existingRows[0];
        // Advance both version and clearGeneration monotonically so a stale device cannot
        // silently reuse a pre-clear version or repopulate cleared activity events.
        const nextVersion = (existing?.version ?? 0) + 1;
        const nextClearGen = readSettingsClearGeneration(existing?.payloadJson) + 1;
        yield* db
          .insert(relayUserSettingsSync)
          .values({
            userId,
            version: nextVersion,
            payloadJson: { [CLEARED_SENTINEL_KEY]: true, [CLEAR_GEN_META_KEY]: nextClearGen },
            updatedByDevice: null,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: relayUserSettingsSync.userId,
            set: {
              version: nextVersion,
              payloadJson: { [CLEARED_SENTINEL_KEY]: true, [CLEAR_GEN_META_KEY]: nextClearGen },
              updatedByDevice: null,
              updatedAt: now,
            },
          });
        // Atomically delete synced activity events in the same transaction under the shared
        // per-user advisory lock so settings and activity clearing can never split or race.
        yield* db.delete(relayUserActivityEvents).where(eq(relayUserActivityEvents.userId, userId));
      });
      yield* transactions.withTransaction(clearTx);
    },
    Effect.mapError((cause) => new SettingsSyncPersistenceError({ operation: "clear", cause })),
  );

  return SettingsSync.of({ get, put, clear });
});

export const layer = Layer.effect(SettingsSync, make);
