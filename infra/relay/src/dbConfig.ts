import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type RelayDatabaseMode = "shared-database" | "stage-branch";

export const DEFAULT_PLANETSCALE_CLUSTER_SIZE = "PS_320";
export const DEFAULT_PLANETSCALE_REPLICAS = 2;
export const DEFAULT_PLANETSCALE_REGION = "us-west";
export const DEFAULT_WORKER_PLACEMENT_REGION = "aws:us-west-2";
export const CLOUDFLARE_HYPERDRIVE_MIN_CONNECTION_LIMIT = 5;

const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/i;
const RESERVED_NON_PROD_DATABASES = new Set(["postgres", "template0", "template1"]);

export function relayDatabaseMode(stage: string): RelayDatabaseMode {
  return stage === "prod" ? "shared-database" : "stage-branch";
}

export function defaultHyperdriveOriginConnectionLimit(mode: RelayDatabaseMode): number {
  return mode === "shared-database" ? 80 : 40;
}

export function assertValidLogicalDatabaseName(
  stage: string,
  databaseName: string,
): Effect.Effect<string, Config.ConfigError> {
  if (!POSTGRES_IDENTIFIER_PATTERN.test(databaseName)) {
    return Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `RELAY_PLANETSCALE_LOGICAL_DATABASE must be a valid PostgreSQL identifier (got ${JSON.stringify(databaseName)}).`,
        }),
      ),
    );
  }
  if (stage === "prod" && databaseName.toLowerCase() !== "postgres") {
    return Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `RELAY_PLANETSCALE_LOGICAL_DATABASE cannot target ${JSON.stringify(databaseName)} on prod stage; must be "postgres" or unset.`,
        }),
      ),
    );
  }
  if (stage !== "prod" && RESERVED_NON_PROD_DATABASES.has(databaseName.toLowerCase())) {
    return Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message: `RELAY_PLANETSCALE_LOGICAL_DATABASE cannot target ${JSON.stringify(databaseName)} on non-prod stage ${JSON.stringify(stage)}; use a dedicated logical database such as "relay_staging".`,
        }),
      ),
    );
  }
  return Effect.succeed(databaseName);
}

const optionalTrimmedStringConfig = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Config.map(
      Option.flatMap((value) => {
        const trimmed = value.trim();
        return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
      }),
    ),
  );

const decodeNonNegativeInt = Schema.decodeUnknownEffect(
  Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
);

const decodeHyperdriveConnectionLimit = Schema.decodeUnknownEffect(
  Schema.NumberFromString.pipe(
    Schema.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(CLOUDFLARE_HYPERDRIVE_MIN_CONNECTION_LIMIT),
    ),
  ),
);

const decodeBooleanLiteral = Schema.decodeUnknownEffect(Schema.Literals(["true", "false"]));

const optionalBooleanConfig = Effect.fn("optionalBooleanConfig")(function* (
  name: string,
  defaultValue: boolean,
) {
  const raw = yield* optionalTrimmedStringConfig(name);
  if (Option.isNone(raw)) return defaultValue;
  return yield* decodeBooleanLiteral(raw.value.toLowerCase()).pipe(
    Effect.map((value) => value === "true"),
    Effect.mapError((error) => new Config.ConfigError(error)),
  );
});

export const relayWorkerPlacementRegionConfig = optionalTrimmedStringConfig(
  "RELAY_WORKER_PLACEMENT_REGION",
).pipe(Config.map(Option.getOrElse(() => DEFAULT_WORKER_PLACEMENT_REGION)));

export interface RelayDatabaseConfig {
  readonly mode: RelayDatabaseMode;
  readonly clusterSize: string;
  readonly replicas: number;
  readonly region: string;
  readonly originConnectionLimit: number;
  readonly createStageBranch: boolean;
  readonly logicalDatabase: string | undefined;
  readonly isolateLogicalDatabases: boolean;
  readonly crossStageRuntimeRoles: ReadonlyArray<string>;
}

export const relayDatabaseConfig = Effect.fn("relayDatabaseConfig")(function* (
  stage: string,
): Effect.fn.Return<RelayDatabaseConfig, Config.ConfigError> {
  const mode = relayDatabaseMode(stage);
  const clusterSize = Option.getOrElse(
    yield* optionalTrimmedStringConfig("RELAY_PLANETSCALE_CLUSTER_SIZE"),
    () => DEFAULT_PLANETSCALE_CLUSTER_SIZE,
  );
  const replicasRaw = yield* optionalTrimmedStringConfig("RELAY_PLANETSCALE_REPLICAS");
  const replicas = Option.isSome(replicasRaw)
    ? yield* decodeNonNegativeInt(replicasRaw.value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      )
    : DEFAULT_PLANETSCALE_REPLICAS;
  const region = Option.getOrElse(
    yield* optionalTrimmedStringConfig("RELAY_PLANETSCALE_REGION"),
    () => DEFAULT_PLANETSCALE_REGION,
  );
  const originConnectionLimitRaw = yield* optionalTrimmedStringConfig(
    "RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT",
  );
  const originConnectionLimit = Option.isSome(originConnectionLimitRaw)
    ? yield* decodeHyperdriveConnectionLimit(originConnectionLimitRaw.value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      )
    : defaultHyperdriveOriginConnectionLimit(mode);
  const createStageBranch = yield* optionalBooleanConfig("RELAY_PLANETSCALE_STAGE_BRANCH", true);
  const isolateLogicalDatabasesFlag = yield* optionalBooleanConfig(
    "RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES",
    false,
  );
  const logicalDatabaseRaw = Option.getOrUndefined(
    yield* optionalTrimmedStringConfig("RELAY_PLANETSCALE_LOGICAL_DATABASE"),
  );
  const logicalDatabase =
    logicalDatabaseRaw === undefined
      ? undefined
      : yield* assertValidLogicalDatabaseName(stage, logicalDatabaseRaw);

  if (mode === "stage-branch" && !createStageBranch && logicalDatabase === undefined) {
    return yield* Effect.fail(
      new Config.ConfigError(
        new ConfigProvider.SourceError({
          message:
            "RELAY_PLANETSCALE_LOGICAL_DATABASE is required when RELAY_PLANETSCALE_STAGE_BRANCH=false so non-prod stages stay isolated from prod's default database.",
        }),
      ),
    );
  }

  const crossStageRolesRaw = Option.getOrUndefined(
    yield* optionalTrimmedStringConfig("RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES"),
  );
  const crossStageRuntimeRoles =
    crossStageRolesRaw === undefined
      ? []
      : crossStageRolesRaw
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);

  return {
    mode,
    clusterSize,
    replicas,
    region,
    originConnectionLimit,
    createStageBranch,
    logicalDatabase,
    isolateLogicalDatabases:
      isolateLogicalDatabasesFlag || (mode === "stage-branch" && !createStageBranch),
    crossStageRuntimeRoles,
  };
});
