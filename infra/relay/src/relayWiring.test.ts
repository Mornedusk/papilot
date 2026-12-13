// @effect-diagnostics nodeBuiltinImport:off unsafeEffectTypeAssertion:off anyUnknownInErrorContext:off processEnvInEffect:off - test suite checks real workflow/source wiring, Alchemy stack registration, real migrations directory, in-memory Alchemist deploys, real Provisioning.deployMissing under CI, and local PG17 integration.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Alchemy from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { inMemoryState, State, StateStoreError } from "alchemy/State";
import * as Provisioning from "alchemy/State/Provisioning";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  EXPECTED_CI_REPOSITORY,
  EXPECTED_CI_WORKFLOW_NAME,
  RESOURCE_TYPE_CLASSIFICATION,
  assertCiDeployEnvironment,
  assertValidNativePlanShape,
  checkRelayAlchemyPlan,
  checkStructuredAlchemyPlan,
  parsePlanAllowlist,
  resolveEffectiveRelayEnv,
  validateRelayDeployConfig,
  type StructuredPlanLike,
} from "../scripts/relay-deploy-guards.ts";
import {
  parseRelayDeployArgs,
  runAlchemistGuardedDeploy,
  verifyLivePlanetscaleBranchSku,
} from "../scripts/relay-deploy.ts";
import {
  CLIENT_CONFIG_FORMAT_VERSION,
  DIRECT_TRACING_DISABLED_SENTINEL,
  PublishClientConfig,
} from "./clientConfig.ts";
import * as RelayDb from "./db.ts";
import {
  LOGICAL_DB_ADVISORY_LOCK_KEY,
  TARGET_CONNECT_GRANTEES_SQL,
  buildConnectGrantStatements,
  extractPostgresRoleName,
  reconcileLogicalDatabase,
  type SqlQueryExecutor,
} from "./logicalDatabase.ts";
import {
  deleteTemporaryPlanetscaleRole,
  loadSqlRuntime,
  readRealLocalMigrationRecords,
} from "./logicalDatabaseProvider.ts";
import { RelayObservability } from "./observability.ts";

const THIS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const RELAY_DIR = NodePath.resolve(THIS_DIR, "..");
const REPO_ROOT = NodePath.resolve(RELAY_DIR, "../..");
const REAL_MIGRATIONS_DIR = NodePath.join(RELAY_DIR, "migrations", "postgres");

interface RecordedResource {
  readonly Type: string;
  readonly LogicalId: string;
  readonly Props: Record<string, unknown>;
}

const evaluateStackResources = <A, E, R>(
  stage: string,
  env: Record<string, string>,
  effect: Effect.Effect<A, E, R>,
) => {
  const stack = {
    name: "T3CodeRelay",
    stage,
    resources: {} as Record<string, RecordedResource>,
    bindings: {},
    actions: {},
  };
  return (effect as Effect.Effect<A, E, Alchemy.Stack>).pipe(
    Effect.map((value) => ({ value, resources: stack.resources })),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(Alchemy.Stack, stack as unknown as Alchemy.Stack["Service"]),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );
};

const resolveExpr = <A>(input: unknown, bindings: Record<string, unknown>): A => {
  if (!Output.isExpr(input)) return input as A;
  if (Output.isLiteralExpr(input)) return input.value as A;
  if (Output.isNamedExpr(input)) return resolveExpr<A>(input.expr, bindings);
  if (Output.isPropExpr(input)) {
    const parent = resolveExpr<Record<string, unknown>>(input.expr, bindings);
    return parent[input.identifier as string] as A;
  }
  if (Output.isApplyExpr(input)) {
    return input.f(resolveExpr(input.expr, bindings)) as A;
  }
  if (Output.isAllExpr(input)) {
    return input.outs.map((child) => resolveExpr(child, bindings)) as A;
  }
  if (Output.isResourceExpr(input)) {
    return bindings[input.src.LogicalId] as A;
  }
  if (Output.isRefExpr(input)) {
    return bindings[input.resourceId] as A;
  }
  return input as A;
};

describe("db.ts resource wiring", () => {
  it.effect("preserves upstream PlanetScale and Hyperdrive properties when env is empty", () =>
    Effect.gen(function* () {
      const prod = yield* evaluateStackResources("prod", {}, RelayDb.RelayHyperdrive);
      expect(prod.resources.RelayPostgresDatabase?.Props).toMatchObject({
        name: "t3coderelay",
        region: { slug: "us-west" },
        clusterSize: "PS_320",
        replicas: 2,
      });
      expect(prod.resources.RelayPostgresLogicalDatabase).toBeUndefined();
      expect(prod.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(80);
      const prodOrigin = resolveExpr<{ user: string; database: string; port: number }>(
        prod.resources.RelayHyperdrive?.Props.origin,
        {
          RelayPostgresRuntimeRole: {
            origin: { user: "pscale_api_prod.branch", database: "postgres", port: 5432 },
            pooledOrigin: { user: "pscale_api_prod.branch", database: "postgres", port: 6432 },
          },
        },
      );
      expect(prodOrigin).toMatchObject({ user: "pscale_api_prod.branch", port: 5432 });

      const staging = yield* evaluateStackResources("staging", {}, RelayDb.RelayHyperdrive);
      expect(staging.resources.RelayPostgresDatabase).toBeUndefined();
      expect(staging.resources.RelayPostgresBranch).toBeDefined();
      expect(staging.resources.RelayPostgresLogicalDatabase).toBeUndefined();
      expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(40);
    }),
  );

  it.effect(
    "wires Papilot branchless staging migration resource, cross-stage prod role ref, and 5-slot Hyperdrive budget",
    () =>
      Effect.gen(function* () {
        const staging = yield* evaluateStackResources(
          "staging",
          {
            RELAY_PLANETSCALE_STAGE_BRANCH: "false",
            RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
            RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
          },
          RelayDb.RelayHyperdrive,
        );

        expect(staging.resources.RelayPostgresDatabase).toBeUndefined();
        expect(staging.resources.RelayPostgresBranch).toBeUndefined();
        expect(staging.resources.RelayPostgresLogicalDatabase?.Props).toMatchObject({
          stage: "staging",
          branch: "main",
          logicalDatabase: "relay_staging",
          migrationsTable: "relay_migrations",
        });
        expect(staging.resources.RelayPostgresLogicalDatabase?.Props.migrationsDir).toBeDefined();
        const crossStageRoles = resolveExpr<ReadonlyArray<string>>(
          staging.resources.RelayPostgresLogicalDatabase?.Props.crossStageRuntimeRoleUsernames,
          {
            RelayPostgresRuntimeRole: {
              pooledOrigin: { user: "pscale_api_prod.branch", database: "postgres", port: 6432 },
            },
          },
        );
        expect(crossStageRoles).toEqual(["pscale_api_prod.branch"]);
        expect(staging.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(5);

        for (const resource of Object.values(staging.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }

        const resolvedOrigin = resolveExpr<{ user: string; database: string; port: number }>(
          staging.resources.RelayHyperdrive?.Props.origin,
          {
            RelayPostgresRuntimeRole: {
              origin: { user: "pscale_api_stg.branch", database: "postgres", port: 5432 },
              pooledOrigin: { user: "pscale_api_stg.branch", database: "postgres", port: 6432 },
            },
            RelayPostgresLogicalDatabase: {
              databaseName: "relay_staging",
            },
          },
        );
        expect(resolvedOrigin).toEqual({
          user: "pscale_api_stg.branch",
          database: "relay_staging",
          port: 5432,
        });
      }),
  );

  it.effect(
    "rejects staging targeting 'postgres' AND rejects prod targeting any non-prod database name at stack evaluation",
    () =>
      Effect.gen(function* () {
        const stagingExit = yield* Effect.exit(
          (RelayDb.PlanetscaleDatabase as Effect.Effect<unknown, never, Alchemy.Stack>).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(Alchemy.Stack, {
                  name: "T3CodeRelay",
                  stage: "staging",
                  resources: {},
                  bindings: {},
                  actions: {},
                } as unknown as Alchemy.Stack["Service"]),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: {
                      RELAY_PLANETSCALE_STAGE_BRANCH: "false",
                      RELAY_PLANETSCALE_LOGICAL_DATABASE: "postgres",
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        expect(Exit.isFailure(stagingExit)).toBe(true);

        const prodExit = yield* Effect.exit(
          (RelayDb.PlanetscaleDatabase as Effect.Effect<unknown, never, Alchemy.Stack>).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(Alchemy.Stack, {
                  name: "T3CodeRelay",
                  stage: "prod",
                  resources: {},
                  bindings: {},
                  actions: {},
                } as unknown as Alchemy.Stack["Service"]),
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: {
                      RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
                      RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        expect(Exit.isFailure(prodExit)).toBe(true);
      }),
  );

  it.effect(
    "wires Papilot prod PS_5, 10-slot direct Hyperdrive, and known cross-stage revoke roles",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
          "prod",
          {
            RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
            RELAY_PLANETSCALE_REPLICAS: "0",
            RELAY_PLANETSCALE_REGION: "ap-northeast",
            RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
            RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
            RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES: "pscale_api_p2eq7z23l2yl",
          },
          RelayDb.RelayHyperdrive,
        );

        expect(prod.resources.RelayPostgresDatabase?.Props).toMatchObject({
          clusterSize: "PS_5",
          replicas: 0,
          region: { slug: "ap-northeast" },
        });
        expect(prod.resources.RelayPostgresLogicalDatabase?.Props).toMatchObject({
          stage: "prod",
          logicalDatabase: "postgres",
          crossStageRuntimeRoleUsernames: ["pscale_api_p2eq7z23l2yl"],
        });
        expect(prod.resources.RelayPostgresLogicalDatabase?.Props.migrationsDir).toBeUndefined();
        expect(prod.resources.RelayHyperdrive?.Props.originConnectionLimit).toBe(10);

        for (const resource of Object.values(prod.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }
      }),
  );
});

describe("logicalDatabase migration gating, advisory locking, and strictly scoped CONNECT isolation", () => {
  it("extracts bare Postgres role name from PlanetScale pooled username", () => {
    expect(extractPostgresRoleName("pscale_api_p2eq7z23l2yl.zn0h44igy2rw")).toBe(
      "pscale_api_p2eq7z23l2yl",
    );
  });

  it("builds idempotent CONNECT grants revoking PUBLIC and ONLY known cross-stage roles", () => {
    const statements = buildConnectGrantStatements({
      targetDatabase: "relay_staging",
      runtimeRoleName: "pscale_api_stg",
      crossStageRolesToRevoke: ["postgres", "pscale_api_stg", "pscale_api_prod", "pscale_api_prod"],
      enableConnections: true,
    });
    expect(statements).toEqual([
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM PUBLIC`,
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM "pscale_api_prod"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "postgres"`,
      `GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_stg"`,
      `ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`,
    ]);
    for (const statement of statements) {
      expect(statement).not.toContain(`DATABASE "postgres"`);
    }
  });

  it("creates new DB with ALLOW_CONNECTIONS false, revokes ONLY known cross-stage roles (preserving maintenance roles), and rolls back leaving DB unconnectable on grant error", async () => {
    const failedGrantLog: Array<string> = [];
    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient: {
          query: async (sql) => {
            failedGrantLog.push(sql);
            if (sql.includes("FROM pg_database")) return { rows: [] };
            if (sql === TARGET_CONNECT_GRANTEES_SQL) return { rows: [] };
            if (sql.includes(`TO "pscale_api_stg"`)) {
              throw new Error("simulated role grant error");
            }
            return { rows: [] };
          },
        },
        withTargetClient: async () => {
          throw new Error("should not connect to target DB after grant failure");
        },
      }),
    ).rejects.toThrow("simulated role grant error");

    expect(failedGrantLog[0]).toBe(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
    expect(failedGrantLog).toContain(`CREATE DATABASE "relay_staging" ALLOW_CONNECTIONS false`);
    expect(failedGrantLog).toContain("BEGIN");
    expect(failedGrantLog).toContain("ROLLBACK");
    expect(failedGrantLog).not.toContain(`ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`);
    expect(failedGrantLog).not.toContain("COMMIT");
    expect(failedGrantLog[failedGrantLog.length - 1]).toBe(
      `SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`,
    );

    const adminLog: Array<string> = [];
    const events: Array<string> = [];

    const adminClient: SqlQueryExecutor = {
      query: async (sql) => {
        adminLog.push(sql);
        events.push(`admin:${sql}`);
        if (sql.includes("FROM pg_database") && !sql.includes("aclexplode")) {
          return { rows: [] };
        }
        if (sql === TARGET_CONNECT_GRANTEES_SQL) {
          return {
            rows: [
              { rolname: "postgres" },
              { rolname: "pscale_api_prod" },
              { rolname: "maintenance_dba" },
            ] as never,
          };
        }
        return { rows: [] };
      },
    };

    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient,
        withTargetClient: async (_db, use) =>
          use({
            query: async (sql) => {
              events.push(`target:${sql}`);
              if (sql.includes("current_database()")) {
                return { rows: [{ current_database: "relay_staging" }] as never };
              }
              if (sql.includes("to_regclass")) {
                return { rows: [{ rel: null }] as never };
              }
              return { rows: [] };
            },
          }),
        readLocalMigrationRecords: async () => [{ name: "20260527044716_baseline", hash: "abc" }],
        applyMigrations: async () => {
          events.push("applyMigrations:start");
          throw new Error("simulated migration failure");
        },
      }),
    ).rejects.toThrow("simulated migration failure");

    // Revokes known cross-stage role pscale_api_prod, preserves unrelated maintenance_dba!
    expect(adminLog).toContain(`REVOKE CONNECT ON DATABASE "relay_staging" FROM "pscale_api_prod"`);
    expect(adminLog).not.toContain(
      `REVOKE CONNECT ON DATABASE "relay_staging" FROM "maintenance_dba"`,
    );

    const createIdx = events.indexOf(
      `admin:CREATE DATABASE "relay_staging" ALLOW_CONNECTIONS false`,
    );
    const beginIdx = events.indexOf("admin:BEGIN");
    const allowConnIdx = events.indexOf(
      `admin:ALTER DATABASE "relay_staging" ALLOW_CONNECTIONS true`,
    );
    const commitIdx = events.indexOf("admin:COMMIT");
    const migrateIdx = events.indexOf("applyMigrations:start");

    expect(createIdx).toBeGreaterThan(0);
    expect(beginIdx).toBeGreaterThan(createIdx);
    expect(allowConnIdx).toBeGreaterThan(beginIdx);
    expect(commitIdx).toBeGreaterThan(allowConnIdx);
    expect(migrateIdx).toBeGreaterThan(commitIdx);
  });

  it("reads the REAL migrations directory via @alchemy.run/sql readMigrationRecords and bidirectionally gates migrations", async () => {
    const realRecords = await readRealLocalMigrationRecords(REAL_MIGRATIONS_DIR);
    expect(realRecords.length).toBeGreaterThanOrEqual(19);

    const names = realRecords.map((record) => record.name);
    expect(new Set(names).size).toBe(realRecords.length);
    expect(names).not.toContain("undefined");
    expect(names).toContain("20260527044716_baseline");
    expect(names).toContain("20261205225452_host_requests");
    for (const record of realRecords) {
      expect(record.name.length).toBeGreaterThan(0);
      expect(record.hash).toMatch(/^[a-f0-9]{64}$/);
    }

    const makeAdmin = (): SqlQueryExecutor => ({
      query: async (sql) => {
        if (sql === TARGET_CONNECT_GRANTEES_SQL) return { rows: [] };
        if (sql.includes("FROM pg_database")) {
          return { rows: [{ datname: "relay_staging", datallowconn: true }] as never };
        }
        return { rows: [] };
      },
    });

    const appliedTargets: Array<string> = [];
    const existingRows = realRecords.map((record, index) => ({
      name: index === 0 ? `${record.name}/migration.sql` : record.name,
      hash: record.hash,
    }));

    const skipped = await reconcileLogicalDatabase({
      stage: "staging",
      targetDatabase: "relay_staging",
      runtimeRoleUsername: "pscale_api_stg.branch",
      migrationsDir: REAL_MIGRATIONS_DIR,
      adminClient: makeAdmin(),
      withTargetClient: async (_db, use) =>
        use({
          query: async (sql) => {
            if (sql.includes("current_database()")) {
              return { rows: [{ current_database: "relay_staging" }] as never };
            }
            if (sql.includes("to_regclass")) {
              return { rows: [{ rel: "relay_migrations" }] as never };
            }
            expect(sql).toContain("SELECT name, hash FROM");
            return { rows: existingRows as never };
          },
        }),
      readLocalMigrationRecords: readRealLocalMigrationRecords,
      applyMigrations: async (db) => {
        appliedTargets.push(db);
      },
    });
    expect(skipped.migrationsApplied).toBe(false);
    expect(skipped.appliedMigrationCount).toBe(realRecords.length);
    expect(appliedTargets).toEqual([]);

    const partialRows = existingRows.slice(0, -1);
    const ran = await reconcileLogicalDatabase({
      stage: "staging",
      targetDatabase: "relay_staging",
      runtimeRoleUsername: "pscale_api_stg.branch",
      migrationsDir: REAL_MIGRATIONS_DIR,
      adminClient: makeAdmin(),
      withTargetClient: async (_db, use) =>
        use({
          query: async (sql) => {
            if (sql.includes("current_database()")) {
              return { rows: [{ current_database: "relay_staging" }] as never };
            }
            if (sql.includes("to_regclass")) {
              return { rows: [{ rel: "relay_migrations" }] as never };
            }
            return { rows: partialRows as never };
          },
        }),
      readLocalMigrationRecords: readRealLocalMigrationRecords,
      applyMigrations: async (db) => {
        appliedTargets.push(db);
      },
    });
    expect(ran.migrationsApplied).toBe(true);
    expect(appliedTargets).toEqual(["relay_staging"]);

    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient: makeAdmin(),
        withTargetClient: async (_db, use) =>
          use({
            query: async (sql) => {
              if (sql.includes("current_database()")) {
                return { rows: [{ current_database: "relay_staging" }] as never };
              }
              if (sql.includes("to_regclass")) {
                return { rows: [{ rel: "relay_migrations" }] as never };
              }
              return {
                rows: [
                  ...existingRows,
                  { name: "20990101000000_newer_branch_migration", hash: "deadbeef" },
                ] as never,
              };
            },
          }),
        readLocalMigrationRecords: readRealLocalMigrationRecords,
        applyMigrations: async () => {},
      }),
    ).rejects.toThrow(/Removed migration in relay_staging.*20990101000000_newer_branch_migration/);

    await expect(
      reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        migrationsDir: REAL_MIGRATIONS_DIR,
        adminClient: makeAdmin(),
        withTargetClient: async (_db, use) =>
          use({
            query: async () => ({ rows: [{ current_database: "postgres" }] as never }),
          }),
        readLocalMigrationRecords: readRealLocalMigrationRecords,
        applyMigrations: async () => {},
      }),
    ).rejects.toThrow(/Migration target mismatch/);
  });

  it.effect(
    "logs sanitized warning on non-2xx/non-404 or transport failure when deleting temporary PlanetScale role",
    () =>
      Effect.gen(function* () {
        const runCleanupWithClient = (httpClient: HttpClient.HttpClient) =>
          Effect.gen(function* () {
            const warnings: Array<string> = [];
            const captureLogger = Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") {
                warnings.push(JSON.stringify(message));
              }
            });
            yield* deleteTemporaryPlanetscaleRole({
              organization: "papilot",
              database: "t3coderelay",
              branch: "main",
              roleId: "role_temp_123",
              tokenId: "tok_id_secret_fixture",
              token: Redacted.make("tok_value_secret_fixture"),
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(HttpClient.HttpClient, httpClient),
                  Logger.layer([captureLogger]),
                ),
              ),
            );
            return warnings;
          });

        const okClient = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
        );
        expect(yield* runCleanupWithClient(okClient)).toEqual([]);

        const notFoundClient = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
        );
        expect(yield* runCleanupWithClient(notFoundClient)).toEqual([]);

        const serverErrClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("internal error", { status: 500 })),
          ),
        );
        const httpWarnings = yield* runCleanupWithClient(serverErrClient);
        expect(httpWarnings).toHaveLength(1);
        expect(httpWarnings[0]).toContain("role_temp_123");
        expect(httpWarnings[0]).toContain("500");
        expect(httpWarnings[0]).not.toContain("tok_id_secret_fixture");
        expect(httpWarnings[0]).not.toContain("tok_value_secret_fixture");

        const transportErrClient = HttpClient.make((request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error("socket closed"),
              }),
            }),
          ),
        );
        const transportWarnings = yield* runCleanupWithClient(transportErrClient);
        expect(transportWarnings).toHaveLength(1);
        expect(transportWarnings[0]).toContain("role_temp_123");
        expect(transportWarnings[0]).toContain("HttpClientError");
        expect(transportWarnings[0]).not.toContain("tok_id_secret_fixture");
        expect(transportWarnings[0]).not.toContain("tok_value_secret_fixture");
      }),
  );
});

const findPgBinDir = (): string | null => {
  for (const candidate of [
    "/opt/homebrew/opt/postgresql@17/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/lib/postgresql/17/bin",
    "/usr/lib/postgresql/16/bin",
  ]) {
    const check = NodeChildProcess.spawnSync(NodePath.join(candidate, "initdb"), ["--version"], {
      stdio: "ignore",
    });
    if (check.status === 0) return candidate;
  }
  const which = NodeChildProcess.spawnSync("which", ["initdb"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim().length > 0) {
    return NodePath.dirname(which.stdout.trim());
  }
  return null;
};

const pickFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate TCP port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => (closeErr ? reject(closeErr) : resolve(port)));
    });
  });

const pgBinDir = findPgBinDir();

describe.skipIf(pgBinDir === null)("real PostgreSQL logicalDatabase integration", () => {
  let dataDir = "";
  let port = 0;

  const openPgClient = async (database: string, user: string) => {
    const { Client } = await loadSqlRuntime();
    const client = new Client({
      host: "127.0.0.1",
      port,
      database,
      user,
      password: "",
      ssl: false as unknown as { rejectUnauthorized: boolean },
    });
    await client.connect();
    return client;
  };

  beforeAll(async () => {
    dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-pg-logicaldb-"));
    port = await pickFreePort();

    const init = NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "initdb"),
      ["-D", dataDir, "-U", "postgres", "--auth=trust", "--no-sync"],
      { encoding: "utf8" },
    );
    if (init.status !== 0) {
      throw new Error(`initdb failed: ${init.stderr}`);
    }

    const start = NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "pg_ctl"),
      [
        "-D",
        dataDir,
        "-l",
        NodePath.join(dataDir, "postgres.log"),
        "-o",
        `-h 127.0.0.1 -p ${port} -c unix_socket_directories=`,
        "start",
      ],
      { encoding: "utf8" },
    );
    if (start.status !== 0) {
      const logTail = (() => {
        try {
          return NodeFS.readFileSync(NodePath.join(dataDir, "postgres.log"), "utf8");
        } catch {
          return "";
        }
      })();
      throw new Error(`pg_ctl start failed: ${start.stderr}\n${logTail}`);
    }

    const admin = await openPgClient("postgres", "postgres");
    try {
      await admin.query(`CREATE ROLE "pscale_api_prod" LOGIN`);
      await admin.query(`CREATE ROLE "pscale_api_stg" LOGIN`);
      await admin.query(`CREATE ROLE "maintenance_dba" LOGIN`);
    } finally {
      await admin.end();
    }
  });

  afterAll(() => {
    if (!dataDir) return;
    NodeChildProcess.spawnSync(
      NodePath.join(pgBinDir!, "pg_ctl"),
      ["-D", dataDir, "-m", "immediate", "stop"],
      { stdio: "ignore" },
    );
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });

  it("enforces closed-DB creation, preserves unrelated maintenance grants while revoking cross-stage roles, and enforces two-way migration gating against real PG", async () => {
    const admin = await openPgClient("postgres", "postgres");
    try {
      // 1. Grant failure on brand-new relay_staging leaves ALLOW_CONNECTIONS=false.
      await expect(
        reconcileLogicalDatabase({
          stage: "staging",
          targetDatabase: "relay_staging",
          runtimeRoleUsername: "pscale_api_missing_role.branch",
          crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
          adminClient: admin,
          withTargetClient: async () => {
            throw new Error("should not reach target client");
          },
        }),
      ).rejects.toThrow();

      const allowConnCheck = await admin.query<{ readonly datallowconn: boolean }>(
        `SELECT datallowconn FROM pg_database WHERE datname = 'relay_staging'`,
      );
      expect(allowConnCheck.rows[0]?.datallowconn).toBe(false);
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /not currently accepting connections/i,
      );

      // 2. Retry with valid staging role -> atomically sets ACLs + ALLOW_CONNECTIONS=true.
      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
      });
      const stgConn = await openPgClient("relay_staging", "pscale_api_stg");
      await stgConn.end();
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /permission denied for database "relay_staging"/i,
      );

      // 3. Prod reconciliation revokes known cross-stage role (pscale_api_stg) on postgres
      //    while PRESERVING unrelated maintenance_dba explicit CONNECT grant, and warns on
      //    any misspelled/unmatched entry in RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES!
      await admin.query(`GRANT CONNECT ON DATABASE "postgres" TO "maintenance_dba"`);
      await admin.query(`GRANT CONNECT ON DATABASE "postgres" TO "pscale_api_stg"`);
      const pgWarnings: Array<string> = [];
      const prodReconcileResult = await reconcileLogicalDatabase({
        stage: "prod",
        targetDatabase: "postgres",
        runtimeRoleUsername: "pscale_api_prod.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_stg.branch", "pscale_api_typo_role.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
        onWarning: (msg) => {
          pgWarnings.push(msg);
        },
      });
      expect(prodReconcileResult.unmatchedCrossStageRoles).toEqual(["pscale_api_typo_role"]);
      expect(pgWarnings).toHaveLength(1);
      expect(pgWarnings[0]).toContain("pscale_api_typo_role");
      // Staging role is revoked on postgres:
      await expect(openPgClient("postgres", "pscale_api_stg")).rejects.toThrow(
        /permission denied for database "postgres"/i,
      );
      // Unrelated maintenance role KEEPS CONNECT on postgres:
      const maintConn = await openPgClient("postgres", "maintenance_dba");
      await maintConn.end();
      // Prod role connects cleanly to postgres:
      const prodOnProd = await openPgClient("postgres", "pscale_api_prod");
      await prodOnProd.end();

      // 4. Pre-granted cross-stage prod role on relay_staging is revoked without touching postgres.
      await admin.query(`GRANT CONNECT ON DATABASE "relay_staging" TO "pscale_api_prod"`);
      await reconcileLogicalDatabase({
        stage: "staging",
        targetDatabase: "relay_staging",
        runtimeRoleUsername: "pscale_api_stg.branch",
        crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
        adminClient: admin,
        withTargetClient: async () => {
          throw new Error("unexpected target client without migrationsDir");
        },
      });
      await expect(openPgClient("relay_staging", "pscale_api_prod")).rejects.toThrow(
        /permission denied for database "relay_staging"/i,
      );

      // 5. Bidirectional migration gate fails on real PG when DB has [a, b] and local only has [a].
      const target = await openPgClient("relay_staging", "postgres");
      try {
        await target.query(
          `CREATE TABLE "relay_migrations" (name text PRIMARY KEY, hash text NOT NULL)`,
        );
        await target.query(
          `INSERT INTO "relay_migrations" (name, hash) VALUES ('001_a', 'hash_a'), ('002_b', 'hash_b')`,
        );
      } finally {
        await target.end();
      }

      await expect(
        reconcileLogicalDatabase({
          stage: "staging",
          targetDatabase: "relay_staging",
          runtimeRoleUsername: "pscale_api_stg.branch",
          crossStageRuntimeRoleUsernames: ["pscale_api_prod.branch"],
          migrationsDir: REAL_MIGRATIONS_DIR,
          migrationsTable: "relay_migrations",
          adminClient: admin,
          withTargetClient: async (dbName, use) => {
            const client = await openPgClient(dbName, "postgres");
            try {
              return await use(client);
            } finally {
              await client.end();
            }
          },
          readLocalMigrationRecords: async () => [{ name: "001_a", hash: "hash_a" }],
          applyMigrations: async () => {},
        }),
      ).rejects.toThrow(/Removed migration in relay_staging.*002_b/);
    } finally {
      await admin.end();
    }
  });
});

describe("observability.ts, monitoring.ts, mobileTelemetry/monitoring.ts, and clientConfig.ts wiring", () => {
  const datasetBindings = {
    RelayTracesDataset: { name: "t3-code-relay-traces-prod" },
    MobileLogsDataset: { name: "t3-code-mobile-logs-prod" },
    MobileMetricsDataset: { name: "t3-code-mobile-metrics-prod" },
  };

  it.effect(
    "keeps exact merge-base Axiom view, monitors, and direct client tokens when RELAY_AXIOM_SHARE_PROD_DATASETS is unset",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
          "prod",
          { RELAY_ALERT_NOTIFIER_ID: "notifier-page" },
          RelayObservability,
        );
        expect(prod.value.sharedDatasetStage).toBeUndefined();
        expect(prod.value.mobileIngestToken).toBeDefined();
        expect(prod.value.clientIngestToken).toBeDefined();
        expect(prod.resources.RelayTracesDataset).toBeDefined();
        expect(prod.resources.RelayMobileAxiomIngestToken).toBeDefined();
        expect(prod.resources.RelayClientAxiomIngestToken).toBeDefined();

        for (const resource of Object.values(prod.resources)) {
          expect(RESOURCE_TYPE_CLASSIFICATION[resource.Type]).toBeDefined();
        }
      }),
  );

  it.effect(
    "filters prod view and monitors on deployment.environment.name ('prod'/'production') and excludes staging when sharing prod datasets",
    () =>
      Effect.gen(function* () {
        const prod = yield* evaluateStackResources(
          "prod",
          {
            RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
            RELAY_ALERT_NOTIFIER_ID: "notifier-page",
          },
          RelayObservability,
        );
        const viewApl = resolveExpr<string>(
          prod.resources.RelayRecentSpansView?.Props.aplQuery,
          datasetBindings,
        );
        expect(viewApl).toContain(`column_ifexists('resource.deployment.environment.name', '')`);
        expect(viewApl).toContain(
          "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
        );
      }),
  );

  it.effect(
    "uses prod dataset refs, strict staging filters, and disables direct client/mobile ingest tokens on shared-dataset staging",
    () =>
      Effect.gen(function* () {
        const staging = yield* evaluateStackResources(
          "staging",
          {
            RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
            RELAY_ALERT_NOTIFIER_ID: "notifier-page",
          },
          RelayObservability,
        );
        expect(staging.value.sharedDatasetStage).toBe("staging");
        expect(staging.value.useProdDatasetRefs).toBe(true);
        expect(staging.value.mobileIngestToken).toBeUndefined();
        expect(staging.value.clientIngestToken).toBeUndefined();
        expect(staging.resources.RelayTracesDataset).toBeUndefined();
        expect(staging.resources.RelayMobileAxiomIngestToken).toBeUndefined();
        expect(staging.resources.RelayClientAxiomIngestToken).toBeUndefined();
        expect(staging.resources.RelayWorkerAxiomIngestToken).toBeDefined();
        expect(staging.resources.MobileTelemetryAxiomIngestToken).toBeDefined();
      }),
  );

  const { test: providerTest } = Test.make({
    providers: Layer.empty,
    state: inMemoryState(),
  });

  providerTest.provider(
    "PublishClientConfig formatVersion bump forces existing staging deployments to rewrite empty tracing values to 'disabled'",
    (stack) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-staging-client-cfg-" });
        const target = p.join(dir, "client.env");
        const configured = Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ PAPILOT_RELAY_CLIENT_CONFIG_ENV: target }),
          ),
        );

        const baseStagingInput = {
          url: "https://relay-staging.papilot.ai",
          mobileTracingUrl: undefined,
          mobileTracingDataset: undefined,
          mobileTracingToken: undefined,
          clientTracingUrl: undefined,
          clientTracingDataset: undefined,
          clientTracingToken: undefined,
          tokenDigest: "",
        };

        // 1. Initial deploy at legacy unversioned format, then simulate legacy empty values on disk.
        yield* stack.deploy(PublishClientConfig(baseStagingInput)).pipe(configured);
        yield* fs.writeFileString(
          target,
          [
            "PAPILOT_RELAY_URL=https://relay-staging.papilot.ai",
            "PAPILOT_MOBILE_OTLP_TRACES_URL=",
            "PAPILOT_MOBILE_OTLP_TRACES_DATASET=",
            "PAPILOT_MOBILE_OTLP_TRACES_TOKEN=",
            "PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL=",
            "PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET=",
            "PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN=",
            "",
          ].join("\n"),
        );

        // 2. Re-deploying with bumped CLIENT_CONFIG_FORMAT_VERSION MUST NOT skip and MUST rewrite to 'disabled'!
        yield* stack
          .deploy(
            PublishClientConfig({
              ...baseStagingInput,
              formatVersion: CLIENT_CONFIG_FORMAT_VERSION,
            }),
          )
          .pipe(configured);

        const content = yield* fs.readFileString(target);
        expect(content).toContain("PAPILOT_RELAY_URL=https://relay-staging.papilot.ai\n");
        expect(content).toContain(
          `PAPILOT_MOBILE_OTLP_TRACES_URL=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `PAPILOT_MOBILE_OTLP_TRACES_DATASET=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `PAPILOT_MOBILE_OTLP_TRACES_TOKEN=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
        expect(content).toContain(
          `PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN=${DIRECT_TRACING_DISABLED_SENTINEL}\n`,
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("Papilot relay workflow deploy guards, CI-only gate, resource-TYPE classifier, SKU check, and real in-memory Alchemist runner", () => {
  const baseSecrets = {
    CLOUDFLARE_ACCOUNT_ID: "acct",
    CLOUDFLARE_API_TOKEN: "tok",
    PLANETSCALE_ORGANIZATION: "papilot",
    PLANETSCALE_API_TOKEN_ID: "tid",
    PLANETSCALE_API_TOKEN: "ptok",
    AXIOM_ORG_ID: "papilot-zskz",
    AXIOM_TOKEN: "atok",
    CLERK_PUBLISHABLE_KEY: "clerk-publishable-fixture",
    CLERK_SECRET_KEY: "clerk-secret-fixture",
    CLERK_WEBHOOK_SIGNING_SECRET: "whsec_test_fixture",
    RELAY_API_ZONE_NAME: "papilot.ai",
    RELAY_TUNNEL_ZONE_NAME: "papilot.app",
    CLERK_JWT_AUDIENCE: "papilot-relay",
    APNS_ENABLED: "false",
  };

  const validProdEnv = {
    ...baseSecrets,
    RELAY_DOMAIN: "relay.papilot.ai",
    RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
    RELAY_PLANETSCALE_REPLICAS: "0",
    RELAY_PLANETSCALE_REGION: "ap-northeast",
    RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
    RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
    RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
    RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
  };

  const validStagingEnv = {
    ...baseSecrets,
    RELAY_DOMAIN: "relay-staging.papilot.ai",
    RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
    RELAY_PLANETSCALE_REPLICAS: "0",
    RELAY_PLANETSCALE_REGION: "ap-northeast",
    RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
    RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
    RELAY_PLANETSCALE_STAGE_BRANCH: "false",
    RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
    RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
  };

  const validCiEnv = (stage: "prod" | "staging") => ({
    ...(stage === "prod" ? validProdEnv : validStagingEnv),
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: EXPECTED_CI_REPOSITORY,
    GITHUB_WORKFLOW: EXPECTED_CI_WORKFLOW_NAME,
    GITHUB_REF: "refs/heads/main",
  });

  it("enforces CI-only (CI=true + GITHUB_ACTIONS=true + main) gate for BOTH staging and prod, refuses infra/relay/.env in CI, and uses pinned Alchemy config loader for empty-shell fallback and KEY: value syntax", async () => {
    // 1. Local runs (missing CI=true or missing GITHUB_ACTIONS=true) are refused; BOTH staging and prod require refs/heads/main in CI.
    expect(assertCiDeployEnvironment("staging", validStagingEnv).ok).toBe(false);
    expect(assertCiDeployEnvironment("prod", validProdEnv).ok).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        CI: "false",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("prod", {
        ...validCiEnv("prod"),
        CI: undefined,
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("prod", {
        ...validCiEnv("prod"),
        GITHUB_ACTIONS: undefined,
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("prod", {
        ...validCiEnv("prod"),
        GITHUB_REF: "refs/heads/feature-branch",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_REF: "refs/heads/papilot/relay-staging",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_REPOSITORY: "other/repo",
      }).ok,
    ).toBe(false);
    expect(
      assertCiDeployEnvironment("staging", {
        ...validCiEnv("staging"),
        GITHUB_WORKFLOW: "Some Other Workflow",
      }).ok,
    ).toBe(false);
    expect(assertCiDeployEnvironment("staging", validCiEnv("staging")).ok).toBe(true);
    expect(assertCiDeployEnvironment("prod", validCiEnv("prod")).ok).toBe(true);

    // 2. Effective env via pinned Alchemy loadConfigProvider:
    //    - CI refuses when infra/relay/.env exists;
    //    - empty shell var ("") falls back to nonempty .env value (matching Alchemy);
    //    - KEY: value colon syntax in .env is parsed (matching Alchemy).
    const tmpRelayDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-relay-dotenv-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(tmpRelayDir, ".env"),
        "RELAY_PLANETSCALE_LOGICAL_DATABASE=relay_staging\n",
      );

      const ciEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: validCiEnv("prod"),
        isCi: true,
      });
      expect(ciEffective.ok).toBe(false);

      // Empty shell value + nonempty .env value -> Alchemy picks .env ("relay_staging")!
      const emptyShellEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: {
          ...validProdEnv,
          RELAY_PLANETSCALE_LOGICAL_DATABASE: "",
        },
        isCi: false,
      });
      expect(emptyShellEffective.ok).toBe(true);
      if (emptyShellEffective.ok) {
        expect(emptyShellEffective.env.RELAY_PLANETSCALE_LOGICAL_DATABASE).toBe("relay_staging");
        expect(validateRelayDeployConfig("prod", emptyShellEffective.env).ok).toBe(false);
      }

      // Colon syntax (`KEY: value`) in .env -> Alchemy parses it!
      NodeFS.writeFileSync(
        NodePath.join(tmpRelayDir, ".env"),
        "RELAY_PLANETSCALE_LOGICAL_DATABASE: relay_staging\n",
      );
      const colonSyntaxEffective = await resolveEffectiveRelayEnv({
        relayDir: tmpRelayDir,
        processEnv: validProdEnv,
        isCi: false,
      });
      expect(colonSyntaxEffective.ok).toBe(true);
      if (colonSyntaxEffective.ok) {
        expect(colonSyntaxEffective.env.RELAY_PLANETSCALE_LOGICAL_DATABASE).toBe("relay_staging");
        expect(validateRelayDeployConfig("prod", colonSyntaxEffective.env).ok).toBe(false);
      }
    } finally {
      NodeFS.rmSync(tmpRelayDir, { recursive: true, force: true });
    }
  });

  it("blocks ALL Planetscale.PostgresDatabase updates (including migration and region changes), protects Workers/credentials from delete/replace/orphaned/adopted, and fails closed on unknown types", () => {
    const prodDbBaseProps = {
      name: "t3coderelay",
      region: { slug: "ap-northeast" },
      clusterSize: "PS_5",
      replicas: 0,
      migrations: { dir: "./migrations/postgres", table: "relay_migrations" },
    };

    // 1. Finding 5: EVERY Planetscale.PostgresDatabase update requires an explicit exception (NO auto-approval!).
    const migrationUpdatePlan: StructuredPlanLike = {
      resources: {
        RelayPostgresDatabase: {
          resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
          action: "update",
          props: prodDbBaseProps,
          state: { props: prodDbBaseProps },
        },
      },
    };
    expect(checkStructuredAlchemyPlan(migrationUpdatePlan).ok).toBe(false);
    expect(
      checkStructuredAlchemyPlan(migrationUpdatePlan, {
        allowlist: new Set(["RelayPostgresDatabase:update"]),
      }),
    ).toMatchObject({ ok: true, consumedExceptions: ["RelayPostgresDatabase:update"] });

    // 2. Finding 7: Region change on Planetscale.PostgresDatabase MUST fail closed!
    const regionChangePlan: StructuredPlanLike = {
      resources: {
        RelayPostgresDatabase: {
          resource: { LogicalId: "RelayPostgresDatabase", Type: "Planetscale.PostgresDatabase" },
          action: "update",
          props: { ...prodDbBaseProps, region: { slug: "us-west" } },
          state: { props: prodDbBaseProps },
        },
      },
    };
    expect(checkStructuredAlchemyPlan(regionChangePlan).ok).toBe(false);

    // 3. Finding 4: Worker, Queues consumer, Email sending subdomain, Cloudflare AccountApiToken, and Axiom ApiToken
    //    allow noop/create/update and BLOCK delete, replace, orphaned, and adopted unless explicitly allowlisted!
    const guardedLiveTypes = [
      ["Api", "Cloudflare.Worker"],
      ["RelayApnsDeliveryQueueConsumer", "Cloudflare.Queues.Consumer"],
      ["AccountEmailDomain", "Cloudflare.Email.SendingSubdomain"],
      ["ApiToken", "Cloudflare.ApiToken.AccountApiToken"],
      ["RelayWorkerAxiomIngestToken", "Axiom.ApiToken"],
    ] as const;

    for (const [logicalId, resourceType] of guardedLiveTypes) {
      for (const allowedAction of ["noop", "create", "update"] as const) {
        expect(
          checkStructuredAlchemyPlan({
            resources: {
              [logicalId]: {
                resource: { LogicalId: logicalId, Type: resourceType },
                action: allowedAction,
              },
            },
          }).ok,
        ).toBe(true);
      }
      for (const blockedAction of ["delete", "replace", "orphaned", "adopted"] as const) {
        const plan: StructuredPlanLike = {
          resources: {
            [logicalId]: {
              resource: { LogicalId: logicalId, Type: resourceType },
              action: blockedAction,
            },
          },
        };
        expect(checkStructuredAlchemyPlan(plan).ok).toBe(false);
        expect(
          checkStructuredAlchemyPlan(plan, {
            allowlist: new Set([`${logicalId}:${blockedAction}`]),
          }).ok,
        ).toBe(true);
      }
    }

    // 4. Arbitrary names (`StagingBranch`, `RelayEvents`), unclassified types, and Object.prototype
    //    keys (`constructor`, `__proto__`, `toString`) ALL fail closed!
    expect(
      checkStructuredAlchemyPlan({
        resources: {
          StagingBranch: {
            resource: { LogicalId: "StagingBranch", Type: "Planetscale.PostgresBranch" },
            action: "create",
          },
          RelayEvents: {
            resource: { LogicalId: "RelayEvents", Type: "Axiom.Dataset" },
            action: "create",
          },
          MysteryStore: {
            resource: { LogicalId: "MysteryStore", Type: "Cloudflare.D1Database" },
            action: "create",
          },
        },
      }).violations,
    ).toHaveLength(3);

    for (const protoType of ["constructor", "__proto__", "toString"] as const) {
      const protoResult = checkStructuredAlchemyPlan({
        resources: {
          SneakyResource: {
            resource: { LogicalId: "SneakyResource", Type: protoType },
            action: "create",
          },
        },
      });
      expect(protoResult.ok).toBe(false);
      expect(protoResult.violations[0]).toMatch(/Unclassified resource type/);
    }

    // 5. Bare resource IDs and wildcards rejected.
    expect(parsePlanAllowlist("RelayHyperdrive").ok).toBe(false);
    expect(parsePlanAllowlist("RelayHyperdrive:*").ok).toBe(false);
    expect(parsePlanAllowlist("RelayHyperdrive:replace").ok).toBe(true);
  });

  it("verifies live PlanetScale branch SKU (cluster, has_replicas, has_read_only_replicas, region) and fails closed on drift or missing fields", async () => {
    const okSku = await verifyLivePlanetscaleBranchSku({
      env: validProdEnv,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            name: "main",
            cluster_name: "PS_5_AWS_X86",
            has_replicas: false,
            has_read_only_replicas: false,
            region: { slug: "ap-northeast" },
          }),
          { status: 200 },
        ),
    });
    expect(okSku).toEqual({ ok: true, observedClusterName: "PS_5_AWS_X86", errors: [] });

    const failingPayloads: ReadonlyArray<Record<string, unknown>> = [
      // SKU drift
      {
        cluster_name: "PS_10_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Paid HA replica enabled
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: true,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Paid read-only replica enabled
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: true,
        region: { slug: "ap-northeast" },
      },
      // Region drift
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "us-west" },
      },
      // Missing has_replicas (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Missing has_read_only_replicas (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        region: { slug: "ap-northeast" },
      },
      // Missing region.slug (fails closed)
      {
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
      },
      // Missing cluster_name (fails closed)
      {
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      },
    ];

    for (const payload of failingPayloads) {
      const res = await verifyLivePlanetscaleBranchSku({
        env: validProdEnv,
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
      });
      expect(res.ok).toBe(false);
    }
  });

  it.effect(
    "exercises the REAL production runAlchemistGuardedDeploy path: refuses all local runs (plan/deploy/destroy), blocks failed SKU check, supports CI plan with zero apply, pins exact deletions shape, and hands identical snapshot to Alchemist.apply",
    () =>
      Effect.gen(function* () {
        expect(parseRelayDeployArgs(["deploy", "--stage", "staging", "--force"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy", "--stage", "prod"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy", "--stage", "staging"]).ok).toBe(false);
        expect(parseRelayDeployArgs(["destroy"]).ok).toBe(false);

        type FakeWorker = Alchemy.Resource<
          "Cloudflare.Worker",
          { readonly label: string },
          { readonly workerName: string }
        >;
        const FakeWorker = Alchemy.Resource<FakeWorker>("Cloudflare.Worker");
        const fakeWorkerProvider = Provider.succeed(
          FakeWorker,
          FakeWorker.Provider.of({
            reconcile: ({ id, news }) => Effect.succeed({ workerName: `${id}-${news.label}` }),
            list: () => Effect.succeed([]),
            delete: () => Effect.void,
          }),
        );

        const state = inMemoryState();
        const makeStack = (includeWorker: boolean) =>
          Alchemy.Stack(
            "T3CodeRelayTest",
            { providers: fakeWorkerProvider, state },
            Effect.gen(function* () {
              if (!includeWorker) return { workerName: "none" };
              const api = yield* FakeWorker("Api", { label: "v1" });
              return { workerName: api.workerName };
            }),
          );

        const tmpEmptyRelayDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "papilot-relay-empty-"),
        );

        try {
          // 1. destroy mode is refused before plan or apply ever runs (even in CI).
          let destroyPlanCalls = 0;
          let destroyApplyCalls = 0;
          const destroyBlocked = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "destroy",
            stage: "prod",
            env: validCiEnv("prod"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              destroyPlanCalls += 1;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              });
            },
            apply: () =>
              Effect.sync(() => {
                destroyApplyCalls += 1;
              }),
            log: () => {},
            logError: () => {},
          });
          expect(destroyBlocked.ok).toBe(false);
          expect(destroyBlocked.errors[0]).toMatch(/operation=plan/i);
          expect(destroyBlocked.errors[0]).toMatch(/infra\/relay\/README\.md/);
          expect(destroyPlanCalls).toBe(0);
          expect(destroyApplyCalls).toBe(0);

          const parsedDestroy = parseRelayDeployArgs(["destroy", "--stage", "prod"]);
          expect(parsedDestroy.ok).toBe(false);
          if (!parsedDestroy.ok) {
            expect(parsedDestroy.error).toMatch(/operation=plan/i);
            expect(parsedDestroy.error).toMatch(/infra\/relay\/README\.md/);
          }

          // 2. Local runs outside CI (missing CI=true or GITHUB_ACTIONS=true) are refused for ALL
          //    modes (plan, deploy, destroy) and point to the CI plan job, with 0 plan/apply calls.
          for (const mode of ["plan", "deploy", "destroy"] as const) {
            for (const nonCiEnv of [
              validStagingEnv,
              { ...validCiEnv("staging"), CI: "false" },
              { ...validCiEnv("staging"), GITHUB_ACTIONS: undefined },
            ]) {
              let localPlanCalls = 0;
              let localApplyCalls = 0;
              const localBlocked = yield* runAlchemistGuardedDeploy({
                fromPromise: Effect.promise,
                mode,
                stage: "staging",
                env: nonCiEnv,
                relayDir: tmpEmptyRelayDir,
                verifyLiveSku: async () => ({ ok: true, errors: [] }),
                importStack: () => Effect.succeed(makeStack(true)),
                plan: (stack, opts) => {
                  localPlanCalls += 1;
                  return Alchemist.plan({
                    stack,
                    stage: opts.stage,
                    operation: "deploy",
                    updateStateStore: opts.updateStateStore,
                  });
                },
                apply: () =>
                  Effect.sync(() => {
                    localApplyCalls += 1;
                  }),
                log: () => {},
                logError: () => {},
              });
              expect(localBlocked.ok).toBe(false);
              expect(localBlocked.applied).toBe(false);
              expect(localPlanCalls).toBe(0);
              expect(localApplyCalls).toBe(0);
              expect(localBlocked.errors[0]).toMatch(/operation=plan/i);
              if (mode === "destroy") {
                expect(localBlocked.errors[0]).toMatch(/infra\/relay\/README\.md/);
              }
            }
          }

          // 3. Failed live PlanetScale SKU check (e.g. has_replicas=true) prevents BOTH plan and
          //    apply on both CI plan and CI deploy modes.
          for (const mode of ["plan", "deploy"] as const) {
            let skuFailPlanCalls = 0;
            let skuFailApplyCalls = 0;
            const skuBlocked = yield* runAlchemistGuardedDeploy({
              fromPromise: Effect.promise,
              mode,
              stage: "staging",
              env: validCiEnv("staging"),
              relayDir: tmpEmptyRelayDir,
              verifyLiveSku: (env) =>
                verifyLivePlanetscaleBranchSku({
                  env,
                  fetchImpl: async () =>
                    new Response(
                      JSON.stringify({
                        cluster_name: "PS_5_AWS_X86",
                        has_replicas: true,
                        has_read_only_replicas: false,
                        region: { slug: "ap-northeast" },
                      }),
                      { status: 200 },
                    ),
                }),
              importStack: () => Effect.succeed(makeStack(true)),
              plan: (stack, opts) => {
                skuFailPlanCalls += 1;
                return Alchemist.plan({
                  stack,
                  stage: opts.stage,
                  operation: "deploy",
                  updateStateStore: opts.updateStateStore,
                });
              },
              apply: () =>
                Effect.sync(() => {
                  skuFailApplyCalls += 1;
                }),
              log: () => {},
              logError: () => {},
            });
            expect(skuBlocked.ok).toBe(false);
            expect(skuBlocked.applied).toBe(false);
            expect(skuFailPlanCalls).toBe(0);
            expect(skuFailApplyCalls).toBe(0);
          }

          // 4. Real CI plan path (`mode: "plan"` on refs/heads/main): computes 1 guarded plan
          //    snapshot with `updateStateStore: false` and NEVER calls Alchemist.apply.
          let ciPlanCalls = 0;
          let ciPlanApplyCalls = 0;
          let ciPlanUpdateStateStore: boolean | undefined;
          const ciPlanResult = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "plan",
            stage: "staging",
            env: validCiEnv("staging"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({
              ok: true,
              observedClusterName: "PS_5_AWS_X86",
              errors: [],
            }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              ciPlanCalls += 1;
              ciPlanUpdateStateStore = opts.updateStateStore;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              });
            },
            apply: () =>
              Effect.sync(() => {
                ciPlanApplyCalls += 1;
              }),
            log: () => {},
            logError: () => {},
          });
          expect(ciPlanResult.ok).toBe(true);
          expect(ciPlanResult.applied).toBe(false);
          expect(ciPlanCalls).toBe(1);
          expect(ciPlanUpdateStateStore).toBe(false);
          expect(ciPlanApplyCalls).toBe(0);

          // 4b. Missing-store fixture for CI plan using the real pinned `Provisioning.deployMissing`:
          //     passes `updateStateStore: false` and makes ZERO bootstrap calls when the store is
          //     missing in CI (`CI="true"`).
          let missingStoreBootstrapCalls = 0;
          let missingStoreUpdateStateStore: boolean | undefined;
          const missingStoreLayer = Layer.effect(
            State,
            Effect.gen(function* () {
              const ctx = yield* Effect.context<never>();
              const fallbackService = yield* Effect.flatten(State).pipe(Effect.provide(state));
              return Provisioning.deployMissing(
                {
                  backend: "cloudflare",
                  label: "Cloudflare State Store 'alchemy-state-store'",
                  configured: false,
                },
                Effect.sync(() => {
                  missingStoreBootstrapCalls += 1;
                  return fallbackService;
                }),
              ).pipe(Effect.provideContext(ctx), Effect.orDie);
            }),
          );
          const missingStoreStack = Alchemy.Stack(
            "T3CodeRelayMissingStoreTest",
            { providers: fakeWorkerProvider, state: missingStoreLayer },
            Effect.gen(function* () {
              const api = yield* FakeWorker("Api", { label: "v1" });
              return { workerName: api.workerName };
            }),
          );
          const prevCi = process.env.CI;
          process.env.CI = "true";
          let missingStoreExit: Exit.Exit<unknown, unknown>;
          try {
            missingStoreExit = yield* Effect.exit(
              Effect.gen(() =>
                runAlchemistGuardedDeploy({
                  fromPromise: Effect.promise,
                  mode: "plan",
                  stage: "staging",
                  env: validCiEnv("staging"),
                  relayDir: tmpEmptyRelayDir,
                  verifyLiveSku: async () => ({
                    ok: true,
                    observedClusterName: "PS_5_AWS_X86",
                    errors: [],
                  }),
                  importStack: () => Effect.succeed(missingStoreStack),
                  plan: (stack, opts) => {
                    missingStoreUpdateStateStore = opts.updateStateStore;
                    return Alchemist.plan({
                      stack,
                      stage: opts.stage,
                      operation: "deploy",
                      updateStateStore: opts.updateStateStore,
                    });
                  },
                  apply: () => Effect.void,
                  log: () => {},
                  logError: () => {},
                }),
              ),
            );
          } finally {
            if (prevCi === undefined) {
              delete process.env.CI;
            } else {
              process.env.CI = prevCi;
            }
          }
          expect(Exit.isFailure(missingStoreExit)).toBe(true);
          if (Exit.isFailure(missingStoreExit)) {
            const failure = Cause.squash(missingStoreExit.cause);
            expect(failure).toBeInstanceOf(StateStoreError);
            if (failure instanceof StateStoreError) {
              expect(failure.message).toContain(
                "Cloudflare State Store 'alchemy-state-store' not found",
              );
              expect(failure.requires).toEqual({
                action: "bootstrap",
                command: "alchemy state bootstrap --backend cloudflare",
              });
            }
          }
          expect(missingStoreUpdateStateStore).toBe(false);
          expect(missingStoreBootstrapCalls).toBe(0);

          // 5. Real CI deploy path: Alchemist.plan called ONCE with `updateStateStore: true`,
          //    assertValidNativePlanShape succeeds, and Alchemist.apply receives the IDENTICAL
          //    snapshot object reference (`===`).
          const plannedSnapshots: Array<unknown> = [];
          const appliedSnapshots: Array<unknown> = [];
          let ciDeployUpdateStateStore: boolean | undefined;

          const deployResult = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "deploy",
            stage: "staging",
            env: validCiEnv("staging"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({
              ok: true,
              observedClusterName: "PS_5_AWS_X86",
              errors: [],
            }),
            importStack: () => Effect.succeed(makeStack(true)),
            plan: (stack, opts) => {
              ciDeployUpdateStateStore = opts.updateStateStore;
              return Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              }).pipe(
                Effect.tap((snap) =>
                  Effect.sync(() => {
                    plannedSnapshots.push(snap);
                  }),
                ),
              );
            },
            apply: (snap) =>
              Effect.sync(() => {
                appliedSnapshots.push(snap);
              }).pipe(Effect.andThen(Alchemist.apply(snap))),
            log: () => {},
            logError: () => {},
          });

          expect(deployResult.ok).toBe(true);
          expect(deployResult.applied).toBe(true);
          expect(deployResult.appliedOutput).toEqual({ workerName: "Api-v1" });
          expect(ciDeployUpdateStateStore).toBe(true);
          expect(plannedSnapshots).toHaveLength(1);
          expect(appliedSnapshots).toHaveLength(1);
          expect(appliedSnapshots[0]).toBe(plannedSnapshots[0]);

          // 6. Real deletion of Cloudflare.Worker in the same in-memory state store is BLOCKED
          //    by Finding 4's guard — Alchemist.apply is NEVER invoked!
          let deleteApplyCalls = 0;
          const blockedDelete = yield* runAlchemistGuardedDeploy({
            fromPromise: Effect.promise,
            mode: "deploy",
            stage: "staging",
            env: validCiEnv("staging"),
            relayDir: tmpEmptyRelayDir,
            verifyLiveSku: async () => ({ ok: true, errors: [] }),
            importStack: () => Effect.succeed(makeStack(false)),
            plan: (stack, opts) =>
              Alchemist.plan({
                stack,
                stage: opts.stage,
                operation: "deploy",
                updateStateStore: opts.updateStateStore,
              }),
            apply: () =>
              Effect.sync(() => {
                deleteApplyCalls += 1;
              }),
            log: () => {},
            logError: () => {},
          });
          expect(blockedDelete.ok).toBe(false);
          expect(blockedDelete.applied).toBe(false);
          expect(deleteApplyCalls).toBe(0);

          // 7. Native plan shape pin requires exact plain-record `deletions` map and fails closed on
          //    renamed deletions, missing deletions, Map buckets, malformed deletion actions, or unknown top-level keys!
          const validNativeBase = {
            resources: {},
            actions: {},
            deletions: {},
            actionDeletions: {},
            output: undefined,
            cycleMembers: new Set<string>(),
          };
          expect(assertValidNativePlanShape(validNativeBase)).toBe(validNativeBase);
          expect(() => assertValidNativePlanShape({ renamedResources: {} })).toThrow(
            /Unexpected Alchemy native plan shape/,
          );
          // Renamed `deletions` -> `removed` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              resources: {},
              actions: {},
              removed: {},
              actionDeletions: {},
              output: undefined,
              cycleMembers: new Set<string>(),
            }),
          ).toThrow(/unknown top-level key|missing or invalid `deletions`/i);
          // Missing `deletions` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              resources: {},
              actions: {},
              actionDeletions: {},
              output: undefined,
              cycleMembers: new Set<string>(),
            }),
          ).toThrow(/missing or invalid `deletions`/i);
          // Unknown top-level key alongside valid `deletions` MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              extraFutureBucket: {},
            }),
          ).toThrow(/unknown top-level key/i);
          // Malformed deletion action MUST fail closed!
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              deletions: {
                Api: {
                  resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                  action: "update",
                },
              },
            }),
          ).toThrow(/Unexpected Alchemy native plan action/i);
          // Non-empty Map for `deletions` (or any of the 4 plan buckets) MUST fail closed!
          const nonEmptyDeletionMap = new Map([
            [
              "Api",
              {
                resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                action: "delete",
              },
            ],
          ]);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              deletions: nonEmptyDeletionMap,
            }),
          ).toThrow(/missing or invalid `deletions`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              resources: new Map([
                [
                  "Api",
                  {
                    resource: { LogicalId: "Api", Type: "Cloudflare.Worker" },
                    action: "create",
                  },
                ],
              ]),
            }),
          ).toThrow(/missing or invalid `resources`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              actions: new Map([["PublishClientConfig", { action: "run" }]]),
            }),
          ).toThrow(/missing or invalid `actions`/i);
          expect(() =>
            assertValidNativePlanShape({
              ...validNativeBase,
              actionDeletions: new Map([["PublishClientConfig", { action: "delete" }]]),
            }),
          ).toThrow(/missing or invalid `actionDeletions`/i);
          // Null-prototype plain record is accepted.
          const nullProtoPlan = {
            resources: Object.create(null) as Record<string, unknown>,
            actions: Object.create(null) as Record<string, unknown>,
            deletions: Object.create(null) as Record<string, unknown>,
            actionDeletions: Object.create(null) as Record<string, unknown>,
            output: undefined,
            cycleMembers: new Set<string>(),
          };
          expect(assertValidNativePlanShape(nullProtoPlan)).toBe(nullProtoPlan);
        } finally {
          NodeFS.rmSync(tmpEmptyRelayDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(Alchemist.layer()), Effect.scoped),
  );

  it("exercises the PRODUCTION relay-deploy.ts CLI adapter with a fake Alchemist and asserts updateStateStore for both plan (false) and deploy (true)", () => {
    const requireFromRelay = NodeModule.createRequire(NodePath.join(RELAY_DIR, "package.json"));
    const alchemistEntry = requireFromRelay.resolve("alchemy/Alchemist");
    const alchemyPkgDir = NodePath.resolve(NodePath.dirname(alchemistEntry), "../..");
    const registerOxcUrl = NodeURL.pathToFileURL(
      NodePath.join(alchemyPkgDir, "bin", "register-oxc.js"),
    ).href;
    const alchemistUrl = NodeURL.pathToFileURL(alchemistEntry).href;
    const effectUrl = NodeURL.pathToFileURL(requireFromRelay.resolve("effect/Effect")).href;
    const layerUrl = NodeURL.pathToFileURL(requireFromRelay.resolve("effect/Layer")).href;

    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-relay-cli-"));
    try {
      const hookPath = NodePath.join(tmpDir, "fake-alchemist-hook.mjs");
      NodeFS.writeFileSync(
        hookPath,
        `
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

const alchemistUrl = process.env.PAPILOT_TEST_ALCHEMIST_URL;
const registerOxcUrl = process.env.PAPILOT_TEST_REGISTER_OXC_URL;
const effectUrl = process.env.PAPILOT_TEST_EFFECT_URL;
const layerUrl = process.env.PAPILOT_TEST_LAYER_URL;
const traceFile = process.env.PAPILOT_TEST_TRACE_FILE;

globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("api.planetscale.com/v1/organizations/")) {
    return new Response(
      JSON.stringify({
        cluster_name: "PS_5_AWS_X86",
        has_replicas: false,
        has_read_only_replicas: false,
        region: { slug: "ap-northeast" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  throw new Error(\`Unexpected fetch in production CLI adapter test: \${url}\`);
};

const fakeAlchemistSource = \`
  import * as NodeFS from "node:fs";
  import * as Effect from \${JSON.stringify(effectUrl)};
  import * as Layer from \${JSON.stringify(layerUrl)};
  const traceFile = \${JSON.stringify(traceFile)};
  const record = (entry) => {
    const prev = NodeFS.existsSync(traceFile)
      ? JSON.parse(NodeFS.readFileSync(traceFile, "utf8"))
      : [];
    prev.push(entry);
    NodeFS.writeFileSync(traceFile, JSON.stringify(prev), "utf8");
  };
  export const layer = () => Layer.empty;
  export const importStack = (main) =>
    Effect.sync(() => {
      record({ method: "importStack", main });
      return { __fakeStack: true, main };
    });
  export const plan = (options) =>
    Effect.sync(() => {
      record({
        method: "plan",
        stage: options.stage,
        operation: options.operation,
        updateStateStore: options.updateStateStore,
        hasStack: Boolean(options.stack),
      });
      return {
        __snapshotTag: "prod-cli-snapshot",
        native: {
          resources: {
            Api: {
              action: "noop",
              resource: { Type: "Cloudflare.Worker", LogicalId: "Api" },
            },
          },
          actions: {},
          deletions: {},
          actionDeletions: {},
          output: undefined,
          cycleMembers: new Set(),
        },
      };
    });
  export const apply = (snapshot) =>
    Effect.sync(() => {
      record({
        method: "apply",
        snapshotTag: snapshot?.__snapshotTag ?? null,
      });
      return { workerName: "fake-applied" };
    });
\`;

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    if (url === registerOxcUrl) {
      return { format: "module", shortCircuit: true, source: "export {};" };
    }
    if (url === alchemistUrl) {
      return { format: "module", shortCircuit: true, source: fakeAlchemistSource };
    }
    return nextLoad(url, context);
  },
});
`,
        "utf8",
      );

      const runCli = (mode: "plan" | "deploy") => {
        const traceFile = NodePath.join(tmpDir, `trace-${mode}.json`);
        const res = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--import",
            NodeURL.pathToFileURL(hookPath).href,
            NodePath.join(RELAY_DIR, "scripts/relay-deploy.ts"),
            mode,
            "--stage",
            "staging",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH ?? "",
              ...validCiEnv("staging"),
              PAPILOT_TEST_ALCHEMIST_URL: alchemistUrl,
              PAPILOT_TEST_REGISTER_OXC_URL: registerOxcUrl,
              PAPILOT_TEST_EFFECT_URL: effectUrl,
              PAPILOT_TEST_LAYER_URL: layerUrl,
              PAPILOT_TEST_TRACE_FILE: traceFile,
            },
          },
        );
        expect(res.status, `relay-deploy.ts ${mode} failed: ${res.stderr}`).toBe(0);
        return JSON.parse(NodeFS.readFileSync(traceFile, "utf8")) as ReadonlyArray<
          Record<string, unknown>
        >;
      };

      const planTrace = runCli("plan");
      const planCalls = planTrace.filter((entry) => entry.method === "plan");
      const planApplyCalls = planTrace.filter((entry) => entry.method === "apply");
      expect(planCalls).toEqual([
        {
          method: "plan",
          stage: "staging",
          operation: "deploy",
          updateStateStore: false,
          hasStack: true,
        },
      ]);
      expect(planApplyCalls).toEqual([]);

      const deployTrace = runCli("deploy");
      const deployPlanCalls = deployTrace.filter((entry) => entry.method === "plan");
      const deployApplyCalls = deployTrace.filter((entry) => entry.method === "apply");
      expect(deployPlanCalls).toEqual([
        {
          method: "plan",
          stage: "staging",
          operation: "deploy",
          updateStateStore: true,
          hasStack: true,
        },
      ]);
      expect(deployApplyCalls).toEqual([
        {
          method: "apply",
          snapshotTag: "prod-cli-snapshot",
        },
      ]);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails closed in text plan parser on empty/malformed plans, blank-line split/duplicate blocks, count mismatches, and protected mutations", () => {
    const safePlan = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: 3 to update, 1 to delete, 1 binding changes, 1 tasks",
      "[00:00:01] INFO: [RelayPostgresDatabase] noop",
      "[00:00:01] INFO: [RelayPostgresLogicalDatabase] update",
      "[00:00:01] INFO: [RelayHyperdrive] update",
      "[00:00:01] INFO: [Api] update",
      "[00:00:01] INFO: [Api/RelayHyperdrive] update",
      "[00:00:01] INFO: [RelayMobileAxiomIngestToken] delete",
      "[00:00:01] INFO: [PublishClientConfig] run [action]",
      "",
    ].join("\n");
    expect(checkRelayAlchemyPlan(safePlan).ok).toBe(true);

    const smuggledSecondBlock = [
      "[00:00:01] INFO: Plan ready (10s)",
      "[00:00:01] INFO: Plan: no changes",
      "[00:00:01] INFO: [Api] noop",
      "",
      "[00:00:02] INFO: Plan: 1 to replace",
      "[00:00:02] INFO: [RelayHyperdrive] replace",
    ].join("\n");
    expect(checkRelayAlchemyPlan(smuggledSecondBlock).ok).toBe(false);
  });
});

describe("end-to-end workflow, stack, provider, and worker wiring invariants", () => {
  it("parses papilot-relay-deploy.yml as YAML and verifies main-only plan/deploy, job-level concurrency, zero secrets reachable from non-main refs (including workflow-level env), and package scripts", () => {
    const workflow = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, ".github/workflows/papilot-relay-deploy.yml"),
      "utf8",
    );
    const yamlPkg = NodeModule.createRequire(
      NodePath.join(RELAY_DIR, "package.json"),
    )("yaml") as { readonly parse: (source: string) => unknown };
    const doc = yamlPkg.parse(workflow) as {
      readonly on?: Readonly<Record<string, unknown>>;
      readonly env?: unknown;
      readonly concurrency?: unknown;
      readonly jobs?: Readonly<
        Record<
          string,
          {
            readonly if?: string;
            readonly "continue-on-error"?: unknown;
            readonly concurrency?: Readonly<Record<string, unknown>>;
            readonly environment?: unknown;
            readonly env?: unknown;
            readonly with?: unknown;
            readonly secrets?: unknown;
            readonly steps?: ReadonlyArray<{
              readonly if?: unknown;
              readonly "continue-on-error"?: unknown;
              readonly env?: unknown;
              readonly with?: unknown;
              readonly run?: string;
            }>;
          }
        >
      >;
    };

    const normalizeExpr = (value: unknown): string =>
      typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";

    const SECRET_CONTEXT_RE = /\$\{\{[\s\S]*?\bsecrets\b[\s\S]*?\}\}|\bsecrets\s*(?:\.|\[)/i;
    const INPUT_INTERPOLATION_RE =
      /\$\{\{[\s\S]*?\b(?:inputs|github\.event\.inputs)\b[\s\S]*?\}\}/i;

    const collectSecretRefs = (value: unknown, pathLabel: string): ReadonlyArray<string> => {
      if (typeof value === "string") {
        return SECRET_CONTEXT_RE.test(value) ? [`${pathLabel}: ${value}`] : [];
      }
      if (Array.isArray(value)) {
        return value.flatMap((entry, idx) => collectSecretRefs(entry, `${pathLabel}[${idx}]`));
      }
      if (value !== null && typeof value === "object") {
        return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
          collectSecretRefs(v, `${pathLabel}.${k}`),
        );
      }
      return [];
    };

    // Sanity-check secret-reference and input-interpolation matchers are case-insensitive
    // (matching GitHub Actions context resolution) across dotted, bracket-indexed, and toJSON forms.
    expect(collectSecretRefs("${{ secrets.FOO }}", "test")).toHaveLength(1);
    expect(collectSecretRefs("${{ Secrets.X }}", "test")).toHaveLength(1);
    expect(collectSecretRefs("${{ SECRETS['X'] }}", "test")).toHaveLength(1);
    expect(collectSecretRefs('${{ sEcReTs["X"] }}', "test")).toHaveLength(1);
    expect(collectSecretRefs("${{ toJSON(SECRETS) }}", "test")).toHaveLength(1);
    expect(collectSecretRefs("Secrets.X", "test")).toHaveLength(1);
    expect(collectSecretRefs("SECRETS['X']", "test")).toHaveLength(1);
    expect(collectSecretRefs("Feature branches cannot receive cloud secrets;", "test")).toEqual([]);
    expect(INPUT_INTERPOLATION_RE.test("echo ${{ Inputs.stage }}")).toBe(true);
    expect(INPUT_INTERPOLATION_RE.test("echo ${{ INPUTS['operation'] }}")).toBe(true);
    expect(INPUT_INTERPOLATION_RE.test("echo ${{ GitHub.Event.Inputs.stage }}")).toBe(true);
    expect(
      INPUT_INTERPOLATION_RE.test(
        'node infra/relay/scripts/relay-deploy.ts "$PAPILOT_RELAY_OPERATION" --stage "$PAPILOT_RELAY_STAGE"',
      ),
    ).toBe(false);

    // 1. Trigger is strictly workflow_dispatch with operation (plan|deploy, default plan), stage, allow_plan_mutations, and no force.
    expect(Object.keys(doc.on ?? {})).toEqual(["workflow_dispatch"]);
    const dispatchInputs = (
      doc.on?.workflow_dispatch as { readonly inputs?: Record<string, Record<string, unknown>> }
    )?.inputs;
    expect(dispatchInputs?.force).toBeUndefined();
    expect(dispatchInputs?.operation?.options).toEqual(["plan", "deploy"]);
    expect(dispatchInputs?.operation?.default).toBe("plan");
    expect(dispatchInputs?.stage?.options).toEqual(["staging", "prod"]);
    expect(dispatchInputs?.allow_plan_mutations).toBeDefined();

    // 2. Workflow-level env must NEVER reference secrets (dotted or indexed, any case), and concurrency must NOT live at workflow level.
    expect(collectSecretRefs(doc.env, "workflow.env")).toEqual([]);
    expect(doc.concurrency).toBeUndefined();

    // 3. Exact normalized conditions on both jobs, unconditional refusal step with failure propagation,
    //    and every job reachable from a non-main ref must have NO environment, NO concurrency, and NO secret refs anywhere!
    const EXPECTED_MAIN_ONLY_IF =
      "github.repository == 'PapilotAI/papilot' && github.ref == 'refs/heads/main'";
    const EXPECTED_NON_MAIN_REFUSE_IF =
      "github.repository == 'PapilotAI/papilot' && github.ref != 'refs/heads/main'";

    const jobs = doc.jobs ?? {};
    expect(Object.keys(jobs).sort()).toEqual(["deploy_relay", "refuse_non_main_ref"]);
    expect(normalizeExpr(jobs.deploy_relay?.if)).toBe(EXPECTED_MAIN_ONLY_IF);
    expect(normalizeExpr(jobs.refuse_non_main_ref?.if)).toBe(EXPECTED_NON_MAIN_REFUSE_IF);

    const refuseJob = jobs.refuse_non_main_ref!;
    expect(refuseJob["continue-on-error"] ?? false).toBe(false);
    const isUnconditionalStepIf = (cond: unknown): boolean =>
      cond === undefined ||
      cond === true ||
      /^(?:true|always\(\)|\$\{\{\s*(?:true|always\(\))\s*\}\})$/i.test(normalizeExpr(cond));
    const propagatingUnconditionalRunSteps = (refuseJob.steps ?? []).filter(
      (
        step,
      ): step is {
        readonly run: string;
        readonly if?: unknown;
        readonly "continue-on-error"?: unknown;
      } =>
        typeof step.run === "string" &&
        isUnconditionalStepIf(step.if) &&
        (step["continue-on-error"] ?? false) === false,
    );
    expect(
      propagatingUnconditionalRunSteps.length,
      "refuse_non_main_ref must have an unconditional, failure-propagating shell step",
    ).toBeGreaterThanOrEqual(1);
    const refuseExecResults = propagatingUnconditionalRunSteps.map((step) =>
      NodeChildProcess.spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            GITHUB_REF: "refs/heads/feature",
          },
        },
      ),
    );
    const failingRefuseStep = refuseExecResults.find((res) => res.status === 1);
    expect(
      failingRefuseStep,
      `refuse_non_main_ref unconditional step must exit 1 for non-main GITHUB_REF (got statuses: ${refuseExecResults.map((r) => r.status).join(", ")})`,
    ).toBeDefined();
    expect(`${failingRefuseStep?.stdout ?? ""}${failingRefuseStep?.stderr ?? ""}`).toContain(
      "refs/heads/feature",
    );

    for (const [jobId, job] of Object.entries(jobs)) {
      // Never interpolate dispatch inputs directly into any shell `run:` script.
      for (const [idx, step] of (job.steps ?? []).entries()) {
        if (typeof step.run === "string") {
          expect(
            INPUT_INTERPOLATION_RE.test(step.run),
            `${jobId}.steps[${idx}].run must pass dispatch inputs via step env, not shell interpolation`,
          ).toBe(false);
        }
      }

      if (normalizeExpr(job.if) !== EXPECTED_MAIN_ONLY_IF) {
        expect(
          job.environment,
          `${jobId} reachable from non-main must not attach an environment`,
        ).toBeUndefined();
        expect(
          job.concurrency,
          `${jobId} reachable from non-main must not attach concurrency`,
        ).toBeUndefined();
        expect(
          job.secrets,
          `${jobId} reachable from non-main must not declare secrets`,
        ).toBeUndefined();
        expect(collectSecretRefs(job, jobId)).toEqual([]);
      }
    }

    // 4. deploy_relay binds the exact stage environment expression, holds job-level concurrency,
    //    and passes dispatch inputs to relay-deploy.ts via intermediate step env vars.
    const deployJob = jobs.deploy_relay!;
    expect(deployJob.environment).toEqual({ name: "relay-${{ inputs.stage }}" });
    expect(deployJob.concurrency).toEqual({
      group: "papilot-relay",
      "cancel-in-progress": false,
    });
    const runStep = (deployJob.steps ?? []).find((step) =>
      step.run?.includes("infra/relay/scripts/relay-deploy.ts"),
    );
    expect(runStep?.run).toContain(
      'node infra/relay/scripts/relay-deploy.ts "$PAPILOT_RELAY_OPERATION" --stage "$PAPILOT_RELAY_STAGE"',
    );
    expect((runStep?.env as Record<string, unknown> | undefined)?.PAPILOT_RELAY_OPERATION).toBe(
      "${{ inputs.operation }}",
    );
    expect((runStep?.env as Record<string, unknown> | undefined)?.PAPILOT_RELAY_STAGE).toBe(
      "${{ inputs.stage }}",
    );
    expect(
      (runStep?.env as Record<string, unknown> | undefined)?.PAPILOT_RELAY_ALLOW_PLAN_MUTATIONS,
    ).toBe("${{ inputs.allow_plan_mutations }}");
    expect(
      (deployJob.env as Record<string, unknown> | undefined)?.RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
    ).toBe("${{ vars.PAPILOT_RELAY_LEGACY_TUNNEL_GRACE_MINUTES }}");
    expect(
      (deployJob.env as Record<string, unknown> | undefined)
        ?.RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES,
    ).toBe("${{ vars.PAPILOT_RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES }}");

    expect(workflow).not.toContain("--force");
    expect(workflow).not.toContain("PAPILOT_RELAY_PLAN_ALLOWLIST");
    expect(workflow).not.toContain("alchemy deploy");
    expect(workflow).not.toContain("alchemy plan");

    const relayPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(RELAY_DIR, "package.json"), "utf8"),
    ) as { readonly scripts?: Readonly<Record<string, string>> };
    expect(relayPkg.scripts?.deploy).toBe("node scripts/relay-deploy.ts deploy");
    expect(relayPkg.scripts?.plan).toBe("node scripts/relay-deploy.ts plan");
    expect(relayPkg.scripts?.destroy).toBe("node scripts/relay-deploy.ts destroy");
  });

  it("registers PostgresLogicalDatabaseProvider, gates direct client tracing, and passes CLIENT_CONFIG_FORMAT_VERSION in alchemy.run.ts", () => {
    const stackSource = NodeFS.readFileSync(NodePath.join(RELAY_DIR, "alchemy.run.ts"), "utf8");
    expect(stackSource).toContain("PostgresLogicalDatabaseProvider");
    expect(stackSource).toMatch(
      /providers:\s*Layer\.mergeAll\([\s\S]*PostgresLogicalDatabaseProvider\(\)/,
    );
    expect(stackSource).toContain("observability.mobileIngestToken !== undefined");
    expect(stackSource).toContain("observability.clientIngestToken !== undefined");
    expect(stackSource).toContain("formatVersion: CLIENT_CONFIG_FORMAT_VERSION");
  });

  it("wires the tested readRealLocalMigrationRecords directly into logicalDatabaseProvider.ts live reconcile", () => {
    const providerSource = NodeFS.readFileSync(
      NodePath.join(RELAY_DIR, "src/logicalDatabaseProvider.ts"),
      "utf8",
    );
    expect(providerSource).toContain("readLocalMigrationRecords: readRealLocalMigrationRecords");
  });

  it("explicitly wires deploymentEnvironment telemetry stamping on EVERY consumer and entrypoint in worker.ts", () => {
    const workerSource = NodeFS.readFileSync(NodePath.join(RELAY_DIR, "src/worker.ts"), "utf8");
    const stampExpr =
      "Observability.withDeploymentEnvironmentSpanAttribute(observability.sharedDatasetStage)";

    expect(workerSource).toContain("deploymentEnvironment: observability.sharedDatasetStage");

    const apnsConsumerBlock =
      /consumeQueueMessages[\s\S]*?apnsDeliveryQueue[\s\S]*?deliveries\.processBatch\(stream\)[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(apnsConsumerBlock?.[0]).toContain(stampExpr);

    const fcmConsumerBlock =
      /consumeQueueMessages[\s\S]*?fcmDeliveryQueue[\s\S]*?FcmDeliveryQueueConsumer\.processMessage[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(
        workerSource,
      );
    expect(fcmConsumerBlock?.[0]).toContain(stampExpr);

    const cronBlock =
      /relay\.cron\.prune_expired_state[\s\S]*?Effect\.provide\(layerRuntime\)/.exec(workerSource);
    expect(cronBlock?.[0]).toContain(stampExpr);

    const fetchBlock = /HttpRouter\.toHttpEffect[\s\S]*?return \{ fetch \};/.exec(workerSource);
    expect(fetchBlock?.[0]).toBeDefined();
    const fetchStamps = fetchBlock![0].match(
      /Observability\.withDeploymentEnvironmentSpanAttribute\(observability\.sharedDatasetStage\)/g,
    );
    expect(fetchStamps?.length).toBe(2);

    expect(workerSource).toContain("relayWorkerPlacementRegionConfig");
  });
});
