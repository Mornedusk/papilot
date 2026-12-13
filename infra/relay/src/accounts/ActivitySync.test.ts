import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import * as ActivitySync from "./ActivitySync.ts";
import * as SettingsSync from "./SettingsSync.ts";

const makeTestLayer = (dbLayer: Layer.Layer<RelayDb.RelayDb>, onTransaction?: () => void) =>
  ActivitySync.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        dbLayer,
        Layer.succeed(RelayDb.RelayTransactions, {
          withTransaction: (effect) => {
            onTransaction?.();
            return effect;
          },
        }),
      ),
    ),
  );

describe("ActivitySync", () => {
  it.effect(
    "paginates incrementally, deduplicates identical re-pushes, propagates updates, and clears",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-12T00:00:00.000Z"));
        let txCount = 0;
        const { layer } = yield* makePgliteRelayDb;
        const sync = yield* Effect.service(ActivitySync.ActivitySync).pipe(
          Effect.provide(makeTestLayer(layer, () => { txCount += 1; })),
        );

        const initial = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 10 });
        expect(initial).toEqual({ events: [], nextSeq: 0, hasMore: false, totalCount: 0 });

        // Push 3 events from Mac
        const firstPush = yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "usage:1",
              at: 1700000001000,
              kind: "token_usage",
              projectId: "proj-1",
              projectName: "Paper A",
              agent: "codex",
              model: "gpt-5.4",
              data: { input: 100, output: 50, total: 150 },
            },
            {
              key: "usage:2",
              at: 1700000002000,
              kind: "token_usage",
              projectId: "proj-1",
              projectName: "Paper A",
              agent: "codex",
              model: "gpt-5.4",
              data: { input: 200, output: 80, total: 280 },
            },
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              data: { action: "accept", count: 1 },
            },
          ],
        });
        expect(firstPush.accepted).toBe(3);
        expect(firstPush.latestSeq).toBeGreaterThan(0);

        // Pull with limit=2 paginates cleanly across pages
        const page1 = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 2 });
        expect(page1.events).toHaveLength(2);
        expect(page1.hasMore).toBe(true);
        expect(page1.totalCount).toBe(3);

        const page2 = yield* sync.pull({ userId: "user-1", afterSeq: page1.nextSeq, limit: 2 });
        expect(page2.events).toHaveLength(1);
        expect(page2.hasMore).toBe(false);
        expect(page2.totalCount).toBe(3);
        expect(page2.events[0]?.key).toBe("decision:1");

        // Re-pushing identical event does NOT bump seq (no redundant pulls!)
        const noopPush = yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              data: { action: "accept", count: 1 },
            },
          ],
        });
        expect(noopPush.latestSeq).toBe(page2.nextSeq);
        const afterNoop = yield* sync.pull({
          userId: "user-1",
          afterSeq: page2.nextSeq,
          limit: 10,
        });
        expect(afterNoop.events).toHaveLength(0);

        // Updating undoneAt DOES bump seq so other devices see the undo!
        yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              undoneAt: 1700000009000,
              data: { action: "accept", count: 1 },
            },
          ],
        });
        const afterUndo = yield* sync.pull({
          userId: "user-1",
          afterSeq: page2.nextSeq,
          limit: 10,
        });
        expect(afterUndo.events).toHaveLength(1);
        expect(afterUndo.events[0]?.undoneAt).toBe(1700000009000);

        // Clear deletes all events for this user without affecting other users
        yield* sync.push({
          userId: "user-2",
          events: [
            { key: "usage:other", at: 1700000001000, kind: "token_usage", data: { total: 10 } },
          ],
        });
        yield* sync.clear({ userId: "user-1" });
        const afterClear1 = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 10 });
        const afterClear2 = yield* sync.pull({ userId: "user-2", afterSeq: 0, limit: 10 });
        expect(afterClear1.totalCount).toBe(0);
        expect(afterClear2.totalCount).toBe(1);
        // 4 pushes + 1 clear must each run inside a transaction with advisory lock.
        expect(txCount).toBe(5);
      }),
  );

  it.effect("rejects a single request batch exceeding MAX_ACTIVITY_SYNC_BATCH", () =>
    Effect.gen(function* () {
      const { layer } = yield* makePgliteRelayDb;
      const sync = yield* Effect.service(ActivitySync.ActivitySync).pipe(
        Effect.provide(makeTestLayer(layer)),
      );
      const oversized = Array.from(
        { length: ActivitySync.MAX_ACTIVITY_SYNC_BATCH + 1 },
        (_, i) => ({
          key: `k:${i}`,
          at: 1700000000000 + i,
          kind: "token_usage",
          data: { total: 1 },
        }),
      );
      const err = yield* Effect.flip(sync.push({ userId: "user-1", events: oversized }));
      expect(err._tag).toBe("ActivitySyncBatchTooLarge");
    }),
  );

  it.effect(
    "rejects stale activity uploads after SettingsSync.clear both while cleared and after recreation",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-12T00:00:00.000Z"));
        const { layer } = yield* makePgliteRelayDb;
        const txLayer = Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect });
        const servicesLayer = Layer.mergeAll(ActivitySync.layer, SettingsSync.layer).pipe(
          Layer.provide(Layer.mergeAll(layer, txLayer)),
        );
        const { activitySync, settingsSync } = yield* Effect.gen(function* () {
          return {
            activitySync: yield* ActivitySync.ActivitySync,
            settingsSync: yield* SettingsSync.SettingsSync,
          };
        }).pipe(Effect.provide(servicesLayer));

        yield* settingsSync.put({ userId: "user-1", expectedVersion: 0, payload: { v: 1 } });
        const okPush = yield* activitySync.push({
          userId: "user-1",
          expectedClearGeneration: 0,
          events: [{ key: "usage:before", at: 1700000001000, kind: "token_usage", data: { total: 10 } }],
        });
        expect(okPush.accepted).toBe(1);

        // Single atomic SettingsSync.clear clears settings AND deletes activity in one transaction.
        yield* settingsSync.clear({ userId: "user-1" });
        expect((yield* activitySync.pull({ userId: "user-1", afterSeq: 0, limit: 10 })).totalCount).toBe(0);

        const conflictCleared = yield* Effect.flip(
          activitySync.push({
            userId: "user-1",
            expectedClearGeneration: 0,
            events: [{ key: "usage:stale-1", at: 1700000002000, kind: "token_usage", data: { total: 20 } }],
          }),
        );
        expect(conflictCleared._tag).toBe("ActivitySyncConflict");
        if (conflictCleared._tag === "ActivitySyncConflict") {
          expect(conflictCleared.clearGeneration).toBe(1);
          expect(conflictCleared.cleared).toBe(true);
        }
        // Legacy request omitting expectedClearGeneration is also rejected while cleared.
        const conflictLegacyCleared = yield* Effect.flip(
          activitySync.push({
            userId: "user-1",
            events: [{ key: "usage:legacy-1", at: 1700000002500, kind: "token_usage", data: { total: 25 } }],
          }),
        );
        expect(conflictLegacyCleared._tag).toBe("ActivitySyncConflict");
        expect((yield* activitySync.pull({ userId: "user-1", afterSeq: 0, limit: 10 })).totalCount).toBe(0);

        const afterClear = yield* settingsSync.get({ userId: "user-1" });
        yield* settingsSync.put({ userId: "user-1", expectedVersion: afterClear.version, payload: { v: 2 } });
        const conflictRecreated = yield* Effect.flip(
          activitySync.push({
            userId: "user-1",
            expectedClearGeneration: 0,
            events: [{ key: "usage:stale-2", at: 1700000003000, kind: "token_usage", data: { total: 30 } }],
          }),
        );
        expect(conflictRecreated._tag).toBe("ActivitySyncConflict");
        if (conflictRecreated._tag === "ActivitySyncConflict") {
          expect(conflictRecreated.clearGeneration).toBe(1);
          expect(conflictRecreated.cleared).toBe(false);
        }
        // Legacy request omitting expectedClearGeneration is still rejected after clear + recreation.
        const conflictLegacyRecreated = yield* Effect.flip(
          activitySync.push({
            userId: "user-1",
            events: [{ key: "usage:legacy-2", at: 1700000003500, kind: "token_usage", data: { total: 35 } }],
          }),
        );
        expect(conflictLegacyRecreated._tag).toBe("ActivitySyncConflict");
        expect((yield* activitySync.pull({ userId: "user-1", afterSeq: 0, limit: 10 })).totalCount).toBe(0);

        const freshPush = yield* activitySync.push({
          userId: "user-1",
          expectedClearGeneration: 1,
          events: [{ key: "usage:fresh", at: 1700000004000, kind: "token_usage", data: { total: 40 } }],
        });
        expect(freshPush.accepted).toBe(1);
      }),
  );
});
