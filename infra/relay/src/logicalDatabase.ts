import { Resource } from "alchemy";
import * as Effect from "effect/Effect";

import { assertValidLogicalDatabaseName } from "./dbConfig.ts";

const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;
export const POSTGRES_ADMIN_ROLE = "postgres";
// Fixed session advisory lock key serializing ACL and migration reconciliation across stages.
export const LOGICAL_DB_ADVISORY_LOCK_KEY = "73420192837465";

export const quotePgIdent = (identifier: string): string => {
  if (!POSTGRES_IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(`Unsafe PostgreSQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier}"`;
};

/**
 * PlanetScale's pooled connection username appends `.<branchId>` for PgBouncer routing;
 * the underlying PostgreSQL `pg_roles.rolname` is the prefix before `.`.
 */
export const extractPostgresRoleName = (username: string): string => {
  const roleName = username.trim().split(".")[0] ?? "";
  if (!POSTGRES_IDENTIFIER_PATTERN.test(roleName)) {
    throw new Error(`Invalid PostgreSQL runtime role name: ${JSON.stringify(username)}`);
  }
  return roleName;
};

export interface ConnectGrantPlan {
  readonly targetDatabase: string;
  readonly runtimeRoleName: string;
  readonly crossStageRolesToRevoke?: ReadonlyArray<string> | undefined;
  readonly enableConnections?: boolean | undefined;
}

/**
 * Builds idempotent CONNECT privilege statements scoped strictly to the stage's own managed
 * database: revokes PUBLIC and ONLY known cross-stage runtime roles (preserving unrelated
 * maintenance/DBA grants), grants CONNECT to `postgres` and the stage's runtime role.
 */
export const buildConnectGrantStatements = ({
  targetDatabase,
  runtimeRoleName,
  crossStageRolesToRevoke = [],
  enableConnections = false,
}: ConnectGrantPlan): ReadonlyArray<string> => {
  const roleIdent = quotePgIdent(runtimeRoleName);
  const targetIdent = quotePgIdent(targetDatabase);
  const adminIdent = quotePgIdent(POSTGRES_ADMIN_ROLE);
  const allowedRoles = new Set([POSTGRES_ADMIN_ROLE, runtimeRoleName]);

  const statements: Array<string> = [`REVOKE CONNECT ON DATABASE ${targetIdent} FROM PUBLIC`];
  const revokedCrossStage = new Set<string>();
  for (const crossStageRole of crossStageRolesToRevoke) {
    if (allowedRoles.has(crossStageRole) || revokedCrossStage.has(crossStageRole)) continue;
    revokedCrossStage.add(crossStageRole);
    statements.push(
      `REVOKE CONNECT ON DATABASE ${targetIdent} FROM ${quotePgIdent(crossStageRole)}`,
    );
  }
  statements.push(
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${adminIdent}`,
    `GRANT CONNECT ON DATABASE ${targetIdent} TO ${roleIdent}`,
  );
  if (enableConnections) {
    statements.push(`ALTER DATABASE ${targetIdent} ALLOW_CONNECTIONS true`);
  }
  return statements;
};

export const TARGET_CONNECT_GRANTEES_SQL = `
SELECT DISTINCT r.rolname
FROM pg_database d,
     LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
JOIN pg_roles r ON r.oid = a.grantee
WHERE d.datname = $1
  AND a.privilege_type = 'CONNECT'
  AND a.grantee <> 0
ORDER BY r.rolname
`.trim();

export interface LocalMigrationRecord {
  readonly name: string;
  readonly hash: string;
}

export interface SqlQueryExecutor {
  readonly query: <Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Promise<{ readonly rows: ReadonlyArray<Row> }>;
}

export interface ReconcileLogicalDatabaseInput {
  readonly stage: string;
  readonly targetDatabase: string;
  readonly runtimeRoleUsername: string;
  readonly crossStageRuntimeRoleUsernames?: ReadonlyArray<string> | undefined;
  readonly migrationsDir?: string | undefined;
  readonly migrationsTable?: string | undefined;
  readonly adminClient: SqlQueryExecutor;
  readonly withTargetClient: <A>(
    databaseName: string,
    use: (client: SqlQueryExecutor) => Promise<A>,
  ) => Promise<A>;
  readonly readLocalMigrationRecords?:
    | ((migrationsDir: string) => Promise<ReadonlyArray<LocalMigrationRecord>>)
    | undefined;
  readonly applyMigrations?:
    | ((databaseName: string, migrationsDir: string, migrationsTable: string) => Promise<void>)
    | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
}

export interface ReconcileLogicalDatabaseResult {
  readonly databaseName: string;
  readonly runtimeRoleName: string;
  readonly migrationsApplied: boolean;
  readonly appliedMigrationCount: number;
  readonly unmatchedCrossStageRoles: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const normalizeAppliedHash = (
  appliedByName: ReadonlyMap<string, string | undefined>,
  name: string,
): { readonly applied: boolean; readonly hash: string | undefined } => {
  if (appliedByName.has(name)) {
    return { applied: true, hash: appliedByName.get(name) };
  }
  const legacyKey = `${name}/migration.sql`;
  if (appliedByName.has(legacyKey)) {
    return { applied: true, hash: appliedByName.get(legacyKey) };
  }
  return { applied: false, hash: undefined };
};

/**
 * Reconciles a stage's logical database under a Postgres session advisory lock: creates missing
 * non-prod DBs with `ALLOW_CONNECTIONS false`, atomically enforces per-DB `CONNECT` grants and
 * re-enables connections before migrations, and bidirectionally gates Drizzle migrations.
 */
export const reconcileLogicalDatabase = async (
  input: ReconcileLogicalDatabaseInput,
): Promise<ReconcileLogicalDatabaseResult> => {
  await Effect.runPromise(assertValidLogicalDatabaseName(input.stage, input.targetDatabase));
  const runtimeRoleName = extractPostgresRoleName(input.runtimeRoleUsername);
  const knownCrossStageRoles = new Set(
    (input.crossStageRuntimeRoleUsernames ?? []).map(extractPostgresRoleName),
  );

  await input.adminClient.query(`SELECT pg_advisory_lock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`);
  try {
    const existingDbResult = await input.adminClient.query<{
      readonly datname: string;
      readonly datallowconn?: boolean;
    }>("SELECT datname, datallowconn FROM pg_database WHERE NOT datistemplate AND datname = $1", [
      input.targetDatabase,
    ]);
    let needsAllowConnections = false;
    if (existingDbResult.rows.length === 0) {
      if (input.stage === "prod") {
        throw new Error(
          `Expected production database ${JSON.stringify(input.targetDatabase)} to exist before grant enforcement.`,
        );
      }
      await input.adminClient.query(
        `CREATE DATABASE ${quotePgIdent(input.targetDatabase)} ALLOW_CONNECTIONS false`,
      );
      needsAllowConnections = true;
    } else if (existingDbResult.rows[0]?.datallowconn === false) {
      needsAllowConnections = true;
    }

    // Atomically revoke PUBLIC and ONLY known cross-stage runtime roles (preserving unrelated
    // maintenance/DBA grants), grant scoped CONNECT, and enable connections BEFORE migrating.
    const unmatchedCrossStageRoles: Array<string> = [];
    await input.adminClient.query("BEGIN");
    try {
      const granteesResult = await input.adminClient.query<{ readonly rolname: string }>(
        TARGET_CONNECT_GRANTEES_SQL,
        [input.targetDatabase],
      );
      const liveGrantees = new Set(
        granteesResult.rows
          .map((row) => row.rolname)
          .filter((role): role is string => typeof role === "string" && role.length > 0),
      );
      const crossStageRolesToRevoke = [...liveGrantees].filter((role) =>
        knownCrossStageRoles.has(role),
      );
      for (const expectedRole of knownCrossStageRoles) {
        if (
          expectedRole !== POSTGRES_ADMIN_ROLE &&
          expectedRole !== runtimeRoleName &&
          !liveGrantees.has(expectedRole)
        ) {
          unmatchedCrossStageRoles.push(expectedRole);
        }
      }

      const grantStatements = buildConnectGrantStatements({
        targetDatabase: input.targetDatabase,
        runtimeRoleName,
        crossStageRolesToRevoke,
        enableConnections: needsAllowConnections,
      });
      for (const sql of grantStatements) {
        await input.adminClient.query(sql);
      }
      await input.adminClient.query("COMMIT");
    } catch (error) {
      await input.adminClient.query("ROLLBACK").catch(() => {});
      throw error;
    }

    if (unmatchedCrossStageRoles.length > 0) {
      const warning = `Cross-stage runtime role(s) [${unmatchedCrossStageRoles.join(", ")}] had no live CONNECT grant on ${JSON.stringify(input.targetDatabase)} (already revoked or misspelled in RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES).`;
      if (input.onWarning) {
        input.onWarning(warning);
      } else {
        process.stderr.write(`Warning: ${warning}\n`);
      }
    }

    let migrationsApplied = false;
    let appliedMigrationCount = 0;

    if (input.migrationsDir !== undefined) {
      const migrationsTable = input.migrationsTable ?? "relay_migrations";
      const localRecords = input.readLocalMigrationRecords
        ? await input.readLocalMigrationRecords(input.migrationsDir)
        : [];

      const seenNames = new Set<string>();
      const localKeys = new Set<string>();
      for (const record of localRecords) {
        if (!record.name || record.name === "undefined") {
          throw new Error(
            `Invalid migration record name read from ${JSON.stringify(input.migrationsDir)}: ${JSON.stringify(record.name)}`,
          );
        }
        if (seenNames.has(record.name)) {
          throw new Error(`Duplicate local migration name: ${JSON.stringify(record.name)}`);
        }
        seenNames.add(record.name);
        localKeys.add(record.name);
        localKeys.add(`${record.name}/migration.sql`);
      }

      const needsMigration = await input.withTargetClient(input.targetDatabase, async (client) => {
        const dbCheck = await client.query<{ readonly current_database: string }>(
          "SELECT current_database() AS current_database",
        );
        const observedDb = dbCheck.rows[0]?.current_database;
        if (observedDb !== input.targetDatabase) {
          throw new Error(
            `Migration target mismatch: expected ${JSON.stringify(input.targetDatabase)}, connected to ${JSON.stringify(observedDb)}.`,
          );
        }

        const tableCheck = await client.query<{ readonly rel: string | null }>(
          "SELECT to_regclass($1) AS rel",
          [`public.${quotePgIdent(migrationsTable)}`],
        );
        if (!tableCheck.rows[0]?.rel) {
          return localRecords.length > 0;
        }

        const appliedResult = await client.query<{
          readonly name?: string;
          readonly hash?: string;
        }>(`SELECT name, hash FROM ${quotePgIdent(migrationsTable)}`);
        const appliedByName = new Map<string, string | undefined>();
        for (const row of appliedResult.rows) {
          if (!isRecord(row) || typeof row.name !== "string") continue;
          appliedByName.set(row.name, typeof row.hash === "string" ? row.hash : undefined);
        }
        appliedMigrationCount = appliedByName.size;

        // Bidirectional check: refuse to deploy an older migration history over a newer schema.
        for (const appliedName of appliedByName.keys()) {
          if (!localKeys.has(appliedName)) {
            throw new Error(
              `Removed migration in ${input.targetDatabase}: applied migration ${JSON.stringify(appliedName)} is missing from local migrations directory ${JSON.stringify(input.migrationsDir)}.`,
            );
          }
        }

        if (localRecords.length === 0) {
          return false;
        }
        for (const record of localRecords) {
          const status = normalizeAppliedHash(appliedByName, record.name);
          if (!status.applied) return true;
          if (status.hash !== undefined && record.hash !== "" && status.hash !== record.hash) {
            throw new Error(
              `Schema drift in ${input.targetDatabase}: migration ${record.name} hash mismatch (expected ${record.hash}, found ${status.hash}).`,
            );
          }
        }
        return false;
      });

      if (needsMigration) {
        if (!input.applyMigrations) {
          throw new Error("applyMigrations handler is required when pending migrations exist.");
        }
        await input.applyMigrations(input.targetDatabase, input.migrationsDir, migrationsTable);
        migrationsApplied = true;
        appliedMigrationCount = localRecords.length;
      }
    }

    return {
      databaseName: input.targetDatabase,
      runtimeRoleName,
      migrationsApplied,
      appliedMigrationCount,
      unmatchedCrossStageRoles,
    };
  } finally {
    await input.adminClient
      .query(`SELECT pg_advisory_unlock(${LOGICAL_DB_ADVISORY_LOCK_KEY})`)
      .catch(() => {});
  }
};

export interface PostgresLogicalDatabaseProps {
  readonly stage: string;
  readonly database: string;
  readonly branch: string;
  readonly logicalDatabase: string;
  readonly runtimeRoleUsername: string;
  readonly crossStageRuntimeRoleUsernames?: ReadonlyArray<string> | undefined;
  readonly migrationsDir?: string | undefined;
  readonly migrationsTable?: string | undefined;
}

export interface PostgresLogicalDatabaseAttributes {
  readonly databaseName: string;
  readonly runtimeRoleName: string;
  readonly migrationsApplied: boolean;
  readonly appliedMigrationCount: number;
}

export type PostgresLogicalDatabase = Resource<
  "T3CodeRelay.PostgresLogicalDatabase",
  PostgresLogicalDatabaseProps,
  PostgresLogicalDatabaseAttributes
>;

export const PostgresLogicalDatabase = Resource<PostgresLogicalDatabase>(
  "T3CodeRelay.PostgresLogicalDatabase",
);
