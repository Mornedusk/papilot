import { describe, expect, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { managedEndpointCleanupConcurrencyConfig } from "./Config.ts";
import {
  DEFAULT_PLANETSCALE_CLUSTER_SIZE,
  DEFAULT_PLANETSCALE_REGION,
  DEFAULT_PLANETSCALE_REPLICAS,
  DEFAULT_WORKER_PLACEMENT_REGION,
  relayDatabaseConfig,
  relayWorkerPlacementRegionConfig,
} from "./dbConfig.ts";

const withEnv = <A, E>(effect: Effect.Effect<A, E>, env: Record<string, string>) =>
  effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))));

const parseConfigWithEnv = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  withEnv(config.parse(ConfigProvider.fromUnknown(env)), env);

describe("relayDatabaseConfig", () => {
  it.effect("preserves exact upstream defaults for prod and staging when env vars are unset", () =>
    Effect.gen(function* () {
      expect(yield* withEnv(relayDatabaseConfig("prod"), {})).toStrictEqual({
        mode: "shared-database",
        clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
        replicas: DEFAULT_PLANETSCALE_REPLICAS,
        region: DEFAULT_PLANETSCALE_REGION,
        originConnectionLimit: 80,
        createStageBranch: true,
        logicalDatabase: undefined,
        isolateLogicalDatabases: false,
        crossStageRuntimeRoles: [],
      });

      expect(yield* withEnv(relayDatabaseConfig("staging"), {})).toStrictEqual({
        mode: "stage-branch",
        clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
        replicas: DEFAULT_PLANETSCALE_REPLICAS,
        region: DEFAULT_PLANETSCALE_REGION,
        originConnectionLimit: 40,
        createStageBranch: true,
        logicalDatabase: undefined,
        isolateLogicalDatabases: false,
        crossStageRuntimeRoles: [],
      });
    }),
  );

  it.effect("supports explicit Papilot PS_5 prod and branchless staging settings", () =>
    Effect.gen(function* () {
      expect(
        yield* withEnv(relayDatabaseConfig("prod"), {
          RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
          RELAY_PLANETSCALE_REPLICAS: "0",
          RELAY_PLANETSCALE_REGION: "ap-northeast",
          RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
          RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
          RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES: "pscale_api_stg, pscale_api_dev ",
        }),
      ).toStrictEqual({
        mode: "shared-database",
        clusterSize: "PS_5",
        replicas: 0,
        region: "ap-northeast",
        originConnectionLimit: 10,
        createStageBranch: true,
        logicalDatabase: undefined,
        isolateLogicalDatabases: true,
        crossStageRuntimeRoles: ["pscale_api_stg", "pscale_api_dev"],
      });

      expect(
        yield* withEnv(relayDatabaseConfig("staging"), {
          RELAY_PLANETSCALE_STAGE_BRANCH: "false",
          RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
          RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
        }),
      ).toStrictEqual({
        mode: "stage-branch",
        clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
        replicas: DEFAULT_PLANETSCALE_REPLICAS,
        region: DEFAULT_PLANETSCALE_REGION,
        originConnectionLimit: 5,
        createStageBranch: false,
        logicalDatabase: "relay_staging",
        isolateLogicalDatabases: true,
        crossStageRuntimeRoles: [],
      });
    }),
  );

  it.effect(
    "rejects non-postgres logical databases on prod and postgres/template/invalid DB names on non-prod stages",
    () =>
      Effect.gen(function* () {
        const prodOverrideExit = yield* Effect.exit(
          withEnv(relayDatabaseConfig("prod"), {
            RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
          }),
        );
        expect(Exit.isFailure(prodOverrideExit)).toBe(true);

        expect(
          (yield* withEnv(relayDatabaseConfig("prod"), {
            RELAY_PLANETSCALE_LOGICAL_DATABASE: "postgres",
          })).logicalDatabase,
        ).toBe("postgres");

        for (const invalidDb of [
          "postgres",
          "POSTGRES",
          "template0",
          "template1",
          "bad-name; drop",
        ]) {
          const exit = yield* Effect.exit(
            withEnv(relayDatabaseConfig("staging"), {
              RELAY_PLANETSCALE_STAGE_BRANCH: "false",
              RELAY_PLANETSCALE_LOGICAL_DATABASE: invalidDb,
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
        }

        const missingExit = yield* Effect.exit(
          withEnv(relayDatabaseConfig("staging"), {
            RELAY_PLANETSCALE_STAGE_BRANCH: "false",
          }),
        );
        expect(Exit.isFailure(missingExit)).toBe(true);
      }),
  );

  it.effect("treats blank env vars as unset (preserving upstream defaults)", () =>
    Effect.gen(function* () {
      const config = yield* withEnv(relayDatabaseConfig("prod"), {
        RELAY_PLANETSCALE_CLUSTER_SIZE: "   ",
        RELAY_PLANETSCALE_REPLICAS: "",
        RELAY_PLANETSCALE_REGION: "",
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "",
        RELAY_PLANETSCALE_STAGE_BRANCH: "",
        RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "",
      });
      expect(config.clusterSize).toBe(DEFAULT_PLANETSCALE_CLUSTER_SIZE);
      expect(config.replicas).toBe(DEFAULT_PLANETSCALE_REPLICAS);
      expect(config.region).toBe(DEFAULT_PLANETSCALE_REGION);
      expect(config.originConnectionLimit).toBe(80);
      expect(config.createStageBranch).toBe(true);
      expect(config.isolateLogicalDatabases).toBe(false);
    }),
  );

  it.effect(
    "rejects invalid replica counts and Hyperdrive limits below Cloudflare's minimum of 5",
    () =>
      Effect.gen(function* () {
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              withEnv(relayDatabaseConfig("prod"), { RELAY_PLANETSCALE_REPLICAS: "-1" }),
            ),
          ),
        ).toBe(true);
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              withEnv(relayDatabaseConfig("staging"), {
                RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "4",
              }),
            ),
          ),
        ).toBe(true);
      }),
  );

  it.effect("defaults Worker placement region to aws:us-west-2 and allows overriding", () =>
    Effect.gen(function* () {
      expect(yield* parseConfigWithEnv(relayWorkerPlacementRegionConfig, {})).toBe(
        DEFAULT_WORKER_PLACEMENT_REGION,
      );
      expect(
        yield* parseConfigWithEnv(relayWorkerPlacementRegionConfig, {
          RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
        }),
      ).toBe("aws:ap-northeast-1");
    }),
  );

  it.effect("reads optional RELAY_TUNNEL_CLEANUP_CONCURRENCY and rejects non-positive values", () =>
    Effect.gen(function* () {
      expect(yield* parseConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {})).toEqual(
        Option.none(),
      );
      expect(
        yield* parseConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
          RELAY_TUNNEL_CLEANUP_CONCURRENCY: "",
        }),
      ).toEqual(Option.none());
      expect(
        yield* parseConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
          RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
        }),
      ).toEqual(Option.some(2));
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            parseConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
              RELAY_TUNNEL_CLEANUP_CONCURRENCY: "0",
            }),
          ),
        ),
      ).toBe(true);
    }),
  );
});
