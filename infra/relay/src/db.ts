import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { relayDatabaseConfig } from "./dbConfig.ts";
import { PostgresLogicalDatabase } from "./logicalDatabase.ts";

export class RelayDb extends Context.Service<
  RelayDb,
  EffectPgDatabase & {
    readonly $client: PgClient;
  }
>()("papilot-relay/db/RelayDb") {}

export class RelayTransactions extends Context.Service<
  RelayTransactions,
  {
    readonly withTransaction: RelayDb["Service"]["$client"]["withTransaction"];
  }
>()("papilot-relay/db/RelayTransactions") {
  static readonly layer = Layer.effect(
    RelayTransactions,
    Effect.gen(function* () {
      const db = yield* RelayDb;
      return RelayTransactions.of({
        withTransaction: db.$client.withTransaction,
      });
    }),
  );
}

export const PlanetscaleDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("RelaySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/postgres",
    dialect: "postgres",
  });

  const dbConfig = yield* relayDatabaseConfig(stage).pipe(Effect.orDie);
  if (
    dbConfig.mode === "shared-database" &&
    dbConfig.logicalDatabase !== undefined &&
    dbConfig.logicalDatabase.toLowerCase() !== "postgres"
  ) {
    return yield* Effect.die(
      new Error(
        `Refusing to evaluate prod stack against non-prod database "${dbConfig.logicalDatabase}".`,
      ),
    );
  }
  const database =
    dbConfig.mode === "shared-database"
      ? yield* Planetscale.PostgresDatabase("RelayPostgresDatabase", {
          // The live PlanetScale database keeps its upstream name: renaming it replaces the database.
          name: "t3coderelay",
          region: { slug: dbConfig.region },
          clusterSize: dbConfig.clusterSize,
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: dbConfig.replicas,
        }).pipe(RemovalPolicy.retain())
      : yield* Planetscale.PostgresDatabase.ref("RelayPostgresDatabase", {
          stage: "prod",
        });
  const branch =
    dbConfig.mode === "stage-branch" && dbConfig.createStageBranch
      ? yield* Planetscale.PostgresBranch("RelayPostgresBranch", {
          database,
          migrations: { dir: schema.out, table: "relay_migrations" },
        })
      : undefined;

  const runtimeRole = yield* Planetscale.PostgresRole("RelayPostgresRuntimeRole", {
    database,
    ...(branch ? { branch } : {}),
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  const prodRuntimeRoleRef =
    dbConfig.mode === "stage-branch" && !dbConfig.createStageBranch
      ? yield* Planetscale.PostgresRole.ref("RelayPostgresRuntimeRole", { stage: "prod" })
      : undefined;

  const logicalDatabase =
    dbConfig.mode === "stage-branch" && !dbConfig.createStageBranch
      ? yield* PostgresLogicalDatabase("RelayPostgresLogicalDatabase", {
          stage,
          database: database.name,
          branch: "main",
          logicalDatabase: dbConfig.logicalDatabase!,
          runtimeRoleUsername: Output.map(runtimeRole.pooledOrigin, (origin) => origin.user),
          crossStageRuntimeRoleUsernames: Output.map(
            prodRuntimeRoleRef!.pooledOrigin,
            (prodOrigin) => [prodOrigin.user, ...dbConfig.crossStageRuntimeRoles],
          ),
          migrationsDir: schema.out,
          migrationsTable: "relay_migrations",
        })
      : dbConfig.mode === "shared-database" && dbConfig.isolateLogicalDatabases
        ? yield* PostgresLogicalDatabase("RelayPostgresLogicalDatabase", {
            stage,
            database: database.name,
            branch: "main",
            logicalDatabase: "postgres",
            runtimeRoleUsername: Output.map(runtimeRole.pooledOrigin, (origin) => origin.user),
            crossStageRuntimeRoleUsernames: dbConfig.crossStageRuntimeRoles,
          })
        : undefined;

  return { branch, database, runtimeRole, logicalDatabase };
});

export const RelayHyperdrive = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const dbConfig = yield* relayDatabaseConfig(stage).pipe(Effect.orDie);
  const { runtimeRole, logicalDatabase } = yield* PlanetscaleDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Hyperdrive pools connections itself, so a PgBouncer in front of Postgres only adds work.
    // Hyperdrive opens every connection the limit allows, and Postgres burns more CPU per query
    // as backends grow: 150 cost ~10 points of CPU, while about 54 were busy at peak.
    origin:
      logicalDatabase !== undefined
        ? Output.map(
            Output.all(runtimeRole.origin, logicalDatabase.databaseName),
            ([origin, database]) => ({ ...origin, database }),
          )
        : dbConfig.logicalDatabase !== undefined
          ? Output.map(runtimeRole.origin, (origin) => ({
              ...origin,
              database: dbConfig.logicalDatabase!,
            }))
          : runtimeRole.origin,
    caching: {
      disabled: true,
    },
    originConnectionLimit: dbConfig.originConnectionLimit,
  });
});
