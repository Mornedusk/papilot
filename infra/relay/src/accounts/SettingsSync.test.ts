import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import * as SettingsSync from "./SettingsSync.ts";

describe("SettingsSync", () => {
  it.effect("stores, increments versions, and detects optimistic-concurrency conflicts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-12T00:00:00.000Z"));
      const { layer } = yield* makePgliteRelayDb;
      const sync = yield* Effect.service(SettingsSync.SettingsSync).pipe(
        Effect.provide(
          SettingsSync.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                layer,
                Layer.succeed(RelayDb.RelayTransactions, { withTransaction: (effect) => effect }),
              ),
            ),
          ),
        ),
      );

      // Initially empty
      const initial = yield* sync.get({ userId: "user-1" });
      expect(initial).toEqual({
        version: 0,
        clearGeneration: 0,
        payload: null,
        updatedAt: null,
        updatedByDevice: null,
      });

      // First write with expectedVersion: 0 succeeds and returns v1
      const first = yield* sync.put({
        userId: "user-1",
        expectedVersion: 0,
        updatedByDevice: "MacBook-Pro",
        payload: { preferences: { theme: "dark" } },
      });
      expect(first).toEqual({
        version: 1,
        clearGeneration: 0,
        updatedAt: "2026-12-12T00:00:00.000Z",
        updatedByDevice: "MacBook-Pro",
      });

      // Read back v1
      const fetched = yield* sync.get({ userId: "user-1" });
      expect(fetched).toEqual({
        version: 1,
        clearGeneration: 0,
        payload: { preferences: { theme: "dark" } },
        updatedAt: "2026-12-12T00:00:00.000Z",
        updatedByDevice: "MacBook-Pro",
      });

      // Stale expectedVersion returns SettingsSyncConflict with latest snapshot
      const conflict = yield* Effect.flip(
        sync.put({
          userId: "user-1",
          expectedVersion: 0,
          updatedByDevice: "Windows-Laptop",
          payload: { preferences: { theme: "light" } },
        }),
      );
      expect(conflict._tag).toBe("SettingsSyncConflict");
      if (conflict._tag === "SettingsSyncConflict") {
        expect(conflict.version).toBe(1);
        expect(conflict.payload).toEqual({ preferences: { theme: "dark" } });
        expect(conflict.updatedByDevice).toBe("MacBook-Pro");
      }

      // Matching expectedVersion succeeds and advances to v2
      yield* TestClock.setTime(Date.parse("2026-12-12T00:05:00.000Z"));
      const second = yield* sync.put({
        userId: "user-1",
        expectedVersion: 1,
        updatedByDevice: "Windows-Laptop",
        payload: { preferences: { theme: "light" }, memory: "# Notes" },
      });
      expect(second).toEqual({
        version: 2,
        clearGeneration: 0,
        updatedAt: "2026-12-12T00:05:00.000Z",
        updatedByDevice: "Windows-Laptop",
      });

      // Oversized payload fails with SettingsSyncTooLarge
      const oversized = yield* Effect.flip(
        sync.put({
          userId: "user-1",
          expectedVersion: 2,
          payload: { blob: "x".repeat(SettingsSync.MAX_SETTINGS_SYNC_BYTES + 1024) },
        }),
      );
      expect(oversized._tag).toBe("SettingsSyncTooLarge");

      // Clear removes cloud payload while monotonically advancing version and clearGeneration
      // so recreating data never collides with a stale device's pre-clear state.
      yield* sync.clear({ userId: "user-1" });
      expect(yield* sync.get({ userId: "user-1" })).toEqual({
        version: 3,
        clearGeneration: 1,
        payload: null,
        updatedAt: null,
        updatedByDevice: null,
      });

      // Omitted, null, or 0 expectedVersion must NOT bypass a newer clear tombstone.
      for (const badExpected of [0, null, undefined] as const) {
        const staleAfterClear = yield* Effect.flip(
          sync.put({
            userId: "user-1",
            ...(badExpected !== undefined ? { expectedVersion: badExpected } : {}),
            updatedByDevice: "MacBook-Pro",
            payload: { preferences: { theme: "stale" } },
          }),
        );
        expect(staleAfterClear._tag).toBe("SettingsSyncConflict");
        if (staleAfterClear._tag === "SettingsSyncConflict") {
          expect(staleAfterClear.version).toBe(3);
          expect(staleAfterClear.clearGeneration).toBe(1);
          expect(staleAfterClear.payload).toBeNull();
        }
      }

      // Recreating after clear advances to v4 (never reuses v1 or v2) and preserves clearGeneration 1.
      const recreated = yield* sync.put({
        userId: "user-1",
        expectedVersion: 3,
        updatedByDevice: "Windows-Laptop",
        payload: { preferences: { theme: "sepia" } },
      });
      expect(recreated.version).toBe(4);
      expect(recreated.clearGeneration).toBe(1);

      // A stale device still holding pre-clear v2 gets a 409 conflict instead of overwriting v4.
      const staleAfterRecreate = yield* Effect.flip(
        sync.put({
          userId: "user-1",
          expectedVersion: 2,
          updatedByDevice: "MacBook-Pro",
          payload: { preferences: { theme: "dark" } },
        }),
      );
      expect(staleAfterRecreate._tag).toBe("SettingsSyncConflict");
      if (staleAfterRecreate._tag === "SettingsSyncConflict") {
        expect(staleAfterRecreate.version).toBe(4);
        expect(staleAfterRecreate.payload).toEqual({ preferences: { theme: "sepia" } });
      }
    }),
  );
});
