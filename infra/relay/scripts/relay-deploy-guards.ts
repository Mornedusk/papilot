// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - standalone Node CLI executed directly in GitHub Actions and local plans.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const GUARDS_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const DEFAULT_RELAY_DIR = NodePath.resolve(GUARDS_DIR, "..");

export type PapilotRelayStage = "prod" | "staging";

export const EXPECTED_COMMON_VARS: Readonly<Record<string, string>> = {
  RELAY_API_ZONE_NAME: "papilot.ai",
  RELAY_TUNNEL_ZONE_NAME: "papilot.app",
  CLERK_JWT_AUDIENCE: "papilot-relay",
  RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
  RELAY_PLANETSCALE_REPLICAS: "0",
  RELAY_PLANETSCALE_REGION: "ap-northeast",
  RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
  RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
  RELAY_AXIOM_SHARE_PROD_DATASETS: "true",
};

export const EXPECTED_STAGE_VARS: Readonly<
  Record<PapilotRelayStage, Readonly<Record<string, string>>>
> = {
  prod: {
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
    RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
  },
  staging: {
    RELAY_PLANETSCALE_STAGE_BRANCH: "false",
    RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
    RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
  },
};

export const EXPECTED_STAGE_DOMAIN: Readonly<Record<PapilotRelayStage, string>> = {
  prod: "relay.papilot.ai",
  staging: "relay-staging.papilot.ai",
};

export const EXPECTED_CI_REPOSITORY = "PapilotAI/papilot";
export const EXPECTED_CI_WORKFLOW_NAME = "Papilot Relay Deploy";
export const EXPECTED_CI_WORKFLOW_PATH = ".github/workflows/papilot-relay-deploy.yml";

const VALID_CLEANUP_MODES = new Set(["off", "dry-run", "enabled"]);
const VALID_APNS_ENVIRONMENTS = new Set(["sandbox", "production"]);
const VALID_BOOLEAN_LITERALS = new Set(["true", "false"]);
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

const REQUIRED_NON_EMPTY_ENV = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "PLANETSCALE_ORGANIZATION",
  "PLANETSCALE_API_TOKEN_ID",
  "PLANETSCALE_API_TOKEN",
  "AXIOM_ORG_ID",
  "AXIOM_TOKEN",
  "CLERK_PUBLISHABLE_KEY",
  "CLERK_SECRET_KEY",
  "CLERK_WEBHOOK_SIGNING_SECRET",
] as const;

const REQUIRED_APNS_ENV = [
  "APNS_ENVIRONMENT",
  "APNS_TEAM_ID",
  "APNS_KEY_ID",
  "APNS_BUNDLE_ID",
  "APNS_PRIVATE_KEY",
] as const;

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

const trimmed = (env: Readonly<Record<string, string | undefined>>, key: string): string =>
  (env[key] ?? "").trim();

export function assertCiDeployEnvironment(
  stage: PapilotRelayStage,
  env: Readonly<Record<string, string | undefined>>,
): ValidationResult {
  const errors: Array<string> = [];
  if (trimmed(env, "CI") !== "true" || trimmed(env, "GITHUB_ACTIONS") !== "true") {
    errors.push(
      `Cloud relay plan and deploy are CI-only (local runs against the cloud are disabled). Dispatch GitHub Actions workflow "${EXPECTED_CI_WORKFLOW_NAME}" on refs/heads/main with operation=plan (or operation=deploy) and stage=${stage}.`,
    );
    return { ok: false, errors };
  }
  const repo = trimmed(env, "GITHUB_REPOSITORY");
  if (repo !== EXPECTED_CI_REPOSITORY) {
    errors.push(
      `Invalid GITHUB_REPOSITORY for relay operation: expected ${JSON.stringify(EXPECTED_CI_REPOSITORY)}, got ${JSON.stringify(repo)}.`,
    );
  }
  const workflow = trimmed(env, "GITHUB_WORKFLOW");
  const workflowRef = trimmed(env, "GITHUB_WORKFLOW_REF");
  if (workflow !== EXPECTED_CI_WORKFLOW_NAME && !workflowRef.includes(EXPECTED_CI_WORKFLOW_PATH)) {
    errors.push(
      `Invalid CI workflow for relay operation: expected "${EXPECTED_CI_WORKFLOW_NAME}" (${EXPECTED_CI_WORKFLOW_PATH}), got workflow=${JSON.stringify(workflow)} ref=${JSON.stringify(workflowRef)}.`,
    );
  }
  const gitRef = trimmed(env, "GITHUB_REF");
  if (gitRef.length === 0) {
    errors.push("Missing GITHUB_REF in CI environment.");
  } else if (gitRef !== "refs/heads/main") {
    errors.push(
      `Papilot relay operations for stage ${JSON.stringify(stage)} are allowed only from refs/heads/main (got ${JSON.stringify(gitRef)}).`,
    );
  }
  return { ok: errors.length === 0, errors };
}

export type EffectiveRelayEnvResult =
  | { readonly ok: true; readonly env: Readonly<Record<string, string | undefined>> }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

export const RELAY_EFFECTIVE_ENV_KEYS: ReadonlyArray<string> = [
  ...REQUIRED_NON_EMPTY_ENV,
  ...Object.keys(EXPECTED_COMMON_VARS),
  ...Object.keys(EXPECTED_STAGE_VARS.prod),
  ...Object.keys(EXPECTED_STAGE_VARS.staging),
  "RELAY_DOMAIN",
  "RELAY_PLANETSCALE_LOGICAL_DATABASE",
  "RELAY_PLANETSCALE_STAGE_BRANCH",
  "RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES",
  "RELAY_PLANETSCALE_CROSS_STAGE_RUNTIME_ROLES",
  "RELAY_TUNNEL_CLEANUP_MODE",
  "RELAY_LEGACY_TUNNEL_CLEANUP_MODE",
  "RELAY_LEGACY_TUNNEL_GRACE_MINUTES",
  "APNS_ENABLED",
  ...REQUIRED_APNS_ENV,
  "GITHUB_ACTIONS",
  "GITHUB_REPOSITORY",
  "GITHUB_WORKFLOW",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_REF",
  "CI",
];

interface PinnedAlchemyConfigModules {
  readonly Effect: {
    readonly runPromise: <A>(effect: unknown) => Promise<A>;
    readonly provide: (layer: unknown) => (effect: unknown) => unknown;
  };
  readonly Config: {
    readonly String: (name: string) => unknown;
    readonly option: (config: unknown) => { readonly parse: (provider: unknown) => unknown };
  };
  readonly Option: {
    readonly none: () => unknown;
    readonly getOrUndefined: <A>(option: unknown) => A | undefined;
  };
  readonly NodeFileSystem: { readonly layer: unknown };
  readonly loadConfigProvider: (envFile: unknown) => {
    readonly pipe: (fn: (effect: unknown) => unknown) => unknown;
  };
}

let cachedAlchemyConfigModules: Promise<PinnedAlchemyConfigModules> | null = null;

function loadPinnedAlchemyConfigModules(): Promise<PinnedAlchemyConfigModules> {
  if (cachedAlchemyConfigModules !== null) return cachedAlchemyConfigModules;
  cachedAlchemyConfigModules = (async () => {
    const req = NodeModule.createRequire(NodePath.join(DEFAULT_RELAY_DIR, "package.json"));
    const [Effect, Config, Option, NodeFileSystem, AlchemyCP] = await Promise.all([
      import(NodeURL.pathToFileURL(req.resolve("effect/Effect")).href),
      import(NodeURL.pathToFileURL(req.resolve("effect/Config")).href),
      import(NodeURL.pathToFileURL(req.resolve("effect/Option")).href),
      import(NodeURL.pathToFileURL(req.resolve("@effect/platform-node/NodeFileSystem")).href),
      import(NodeURL.pathToFileURL(req.resolve("alchemy/Util/ConfigProvider")).href),
    ]);
    return {
      Effect,
      Config,
      Option,
      NodeFileSystem,
      loadConfigProvider: AlchemyCP.loadConfigProvider,
    } as PinnedAlchemyConfigModules;
  })();
  return cachedAlchemyConfigModules;
}

/**
 * Resolves the exact environment Alchemy's pinned `loadConfigProvider` will see in `relayDir`
 * (including empty-shell fallback to `.env` and `KEY: value` colon syntax).
 * In CI, refuses to run if `infra/relay/.env` exists so untracked files cannot alter CI vars.
 */
export async function resolveEffectiveRelayEnv(options: {
  readonly relayDir: string;
  readonly processEnv: Readonly<Record<string, string | undefined>>;
  readonly isCi: boolean;
}): Promise<EffectiveRelayEnvResult> {
  const dotEnvPath = NodePath.join(options.relayDir, ".env");
  const hasDotEnv = NodeFS.existsSync(dotEnvPath);
  if (options.isCi && hasDotEnv) {
    return {
      ok: false,
      errors: [
        `Refusing to run in CI while ${JSON.stringify(dotEnvPath)} exists; remove it so Alchemy consumes only GitHub Actions environment variables.`,
      ],
    };
  }

  const { Effect, Config, Option, NodeFileSystem, loadConfigProvider } =
    await loadPinnedAlchemyConfigModules();

  const keysToRead = new Set<string>([
    ...RELAY_EFFECTIVE_ENV_KEYS,
    ...Object.keys(options.processEnv),
  ]);
  const prevCwd = process.cwd();
  const swapEnv = options.processEnv !== process.env;
  const savedEnv = swapEnv ? { ...process.env } : undefined;

  const resolved: Record<string, string | undefined> = {};
  try {
    if (prevCwd !== options.relayDir) {
      process.chdir(options.relayDir);
    }
    if (swapEnv) {
      for (const key of Object.keys(process.env)) {
        delete process.env[key];
      }
      for (const [key, value] of Object.entries(options.processEnv)) {
        if (value !== undefined) {
          process.env[key] = value;
        }
      }
    }
    const provider = await Effect.runPromise(
      loadConfigProvider(Option.none()).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    for (const key of keysToRead) {
      const opt = await Effect.runPromise(Config.option(Config.String(key)).parse(provider));
      const value = Option.getOrUndefined<string>(opt);
      if (value !== undefined) {
        resolved[key] = value;
      }
    }
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Failed to load effective relay environment via Alchemy config loader: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  } finally {
    if (swapEnv && savedEnv !== undefined) {
      for (const key of Object.keys(process.env)) {
        delete process.env[key];
      }
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value !== undefined) {
          process.env[key] = value;
        }
      }
    }
    if (process.cwd() !== prevCwd) {
      process.chdir(prevCwd);
    }
  }

  return { ok: true, env: resolved };
}

export function validateRelayDeployConfig(
  stage: string,
  env: Readonly<Record<string, string | undefined>>,
): ValidationResult {
  const errors: Array<string> = [];
  if (stage !== "prod" && stage !== "staging") {
    return {
      ok: false,
      errors: [
        `Unsupported Papilot relay stage ${JSON.stringify(stage)}; expected "prod" or "staging".`,
      ],
    };
  }

  for (const key of REQUIRED_NON_EMPTY_ENV) {
    if (trimmed(env, key).length === 0) {
      errors.push(`Missing required env var: ${key}`);
    }
  }

  for (const [key, expected] of Object.entries(EXPECTED_COMMON_VARS)) {
    const actual = trimmed(env, key);
    if (actual !== expected) {
      errors.push(
        `Invalid ${key} for ${stage}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  for (const [key, expected] of Object.entries(EXPECTED_STAGE_VARS[stage])) {
    const actual = trimmed(env, key);
    if (actual !== expected) {
      errors.push(
        `Invalid ${key} for ${stage}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  const relayDomain = trimmed(env, "RELAY_DOMAIN");
  if (relayDomain.length > 0 && relayDomain !== EXPECTED_STAGE_DOMAIN[stage]) {
    errors.push(
      `Invalid RELAY_DOMAIN for ${stage}: expected ${JSON.stringify(EXPECTED_STAGE_DOMAIN[stage])} (or unset), got ${JSON.stringify(relayDomain)}`,
    );
  }

  if (stage === "prod") {
    const logicalDb = trimmed(env, "RELAY_PLANETSCALE_LOGICAL_DATABASE");
    if (logicalDb.length > 0 && logicalDb !== "postgres") {
      errors.push(
        `Unexpected RELAY_PLANETSCALE_LOGICAL_DATABASE on prod: ${JSON.stringify(logicalDb)}`,
      );
    }
    const stageBranch = trimmed(env, "RELAY_PLANETSCALE_STAGE_BRANCH");
    if (stageBranch.length > 0 && stageBranch.toLowerCase() !== "true") {
      errors.push(
        `Unexpected RELAY_PLANETSCALE_STAGE_BRANCH on prod: ${JSON.stringify(stageBranch)}`,
      );
    }
  } else {
    const isolateFlag = trimmed(env, "RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES");
    if (isolateFlag.length > 0) {
      const normalized = isolateFlag.toLowerCase();
      if (!VALID_BOOLEAN_LITERALS.has(normalized) || normalized !== "true") {
        errors.push(
          `Invalid RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES on staging: expected "true" (or unset), got ${JSON.stringify(isolateFlag)}`,
        );
      }
    }
  }

  for (const modeKey of [
    "RELAY_TUNNEL_CLEANUP_MODE",
    "RELAY_LEGACY_TUNNEL_CLEANUP_MODE",
  ] as const) {
    const mode = trimmed(env, modeKey);
    if (mode.length > 0 && !VALID_CLEANUP_MODES.has(mode)) {
      errors.push(
        `Invalid ${modeKey} for ${stage}: expected one of off|dry-run|enabled, got ${JSON.stringify(mode)}`,
      );
    }
  }

  const legacyGrace = trimmed(env, "RELAY_LEGACY_TUNNEL_GRACE_MINUTES");
  if (legacyGrace.length > 0 && !POSITIVE_INT_PATTERN.test(legacyGrace)) {
    errors.push(
      `Invalid RELAY_LEGACY_TUNNEL_GRACE_MINUTES for ${stage}: expected a positive integer, got ${JSON.stringify(legacyGrace)}`,
    );
  }

  const apnsEnabled = trimmed(env, "APNS_ENABLED");
  if (!VALID_BOOLEAN_LITERALS.has(apnsEnabled)) {
    errors.push(
      `Invalid APNS_ENABLED for ${stage}: expected "true" or "false", got ${JSON.stringify(apnsEnabled)}`,
    );
  } else if (apnsEnabled === "true") {
    for (const key of REQUIRED_APNS_ENV) {
      if (trimmed(env, key).length === 0) {
        errors.push(`Missing required APNs env var (APNS_ENABLED is "true"): ${key}`);
      }
    }
  }
  const apnsEnv = trimmed(env, "APNS_ENVIRONMENT");
  if (apnsEnv.length > 0 && !VALID_APNS_ENVIRONMENTS.has(apnsEnv)) {
    errors.push(
      `Invalid APNS_ENVIRONMENT for ${stage}: expected sandbox|production, got ${JSON.stringify(apnsEnv)}`,
    );
  }

  return { ok: errors.length === 0, errors };
}

const ALLOWLIST_PAIR_PATTERN =
  /^([A-Za-z0-9_./-]+):(create|update|adopted|replace|delete|orphaned)$/;

export type ParsedAllowlistResult =
  | { readonly ok: true; readonly allowlist: ReadonlySet<string> }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

export function parsePlanAllowlist(raw: string | undefined): ParsedAllowlistResult {
  if (!raw || raw.trim().length === 0) {
    return { ok: true, allowlist: new Set() };
  }
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const allowlist = new Set<string>();
  const errors: Array<string> = [];
  for (const entry of entries) {
    if (!ALLOWLIST_PAIR_PATTERN.test(entry)) {
      errors.push(
        `Invalid plan exception ${JSON.stringify(entry)}: expected exact "LogicalId:action" pair (e.g. "RelayHyperdrive:replace"; bare resource IDs and wildcards are rejected).`,
      );
      continue;
    }
    allowlist.add(entry);
  }
  return errors.length === 0 ? { ok: true, allowlist } : { ok: false, errors };
}

export type ResourceTypeClass = "billed-protected" | "destructive-guarded" | "routine-mutable";

export const RESOURCE_TYPE_CLASSIFICATION: Readonly<Record<string, ResourceTypeClass>> = {
  // Billed PlanetScale clusters/branches and Axiom datasets: EVERY mutation (including update)
  // requires an exact per-run LogicalId:action exception (plus live branch SKU verification).
  "Planetscale.PostgresDatabase": "billed-protected",
  "Planetscale.PostgresBranch": "billed-protected",
  "Planetscale.MySQLDatabase": "billed-protected",
  "Planetscale.MySQLBranch": "billed-protected",
  "Axiom.Dataset": "billed-protected",

  // Live service, credentials, and stateful resources: allow noop/create/update; require exact
  // per-run LogicalId:action exception for delete, replace, orphaned, or adopted.
  "Cloudflare.Worker": "destructive-guarded",
  "Cloudflare.Queues.Consumer": "destructive-guarded",
  "Cloudflare.Email.SendingSubdomain": "destructive-guarded",
  "Cloudflare.ApiToken.AccountApiToken": "destructive-guarded",
  "Axiom.ApiToken": "destructive-guarded",
  "Cloudflare.Hyperdrive": "destructive-guarded",
  "T3CodeRelay.PostgresLogicalDatabase": "destructive-guarded",
  "Planetscale.PostgresRole": "destructive-guarded",
  "Planetscale.PostgresDefaultRole": "destructive-guarded",
  "Cloudflare.R2.Bucket": "destructive-guarded",
  "Cloudflare.Zone.Zone": "destructive-guarded",
  "Cloudflare.Queues.Queue": "destructive-guarded",
  "Alchemy.KeyPair": "destructive-guarded",
  "Alchemy.Random": "destructive-guarded",

  // Non-credential observability views/monitors/dashboards and ephemeral helper resources.
  "Axiom.View": "routine-mutable",
  "Axiom.Monitor": "routine-mutable",
  "Axiom.Dashboard": "routine-mutable",
  "Drizzle.Schema": "routine-mutable",
  "T3CodeRelay.PreviewTunnelSweep": "routine-mutable",
};

const ALL_MUTATION_ACTIONS = new Set([
  "create",
  "update",
  "adopted",
  "replace",
  "delete",
  "orphaned",
]);
const GUARDED_BLOCKED_ACTIONS = new Set(["delete", "replace", "orphaned", "adopted"]);
const VALID_RESOURCE_ACTIONS = new Set(["create", "update", "adopted", "replace", "noop"]);
const VALID_DELETION_ACTIONS = new Set(["delete", "orphaned"]);
const VALID_ACTION_APPLY_ACTIONS = new Set(["run", "noop"]);
const VALID_ACTION_DELETE_ACTIONS = new Set(["delete"]);
const ALLOWED_NATIVE_PLAN_KEYS = new Set([
  "resources",
  "actions",
  "deletions",
  "actionDeletions",
  "output",
  "selectedFqns",
  "cycleMembers",
  "defaultMode",
  "destroy",
]);

export interface StructuredPlanResourceNode {
  readonly resource: {
    readonly LogicalId: string;
    readonly Type: string;
    readonly FQN?: string;
  };
  readonly action: "create" | "update" | "adopted" | "replace" | "delete" | "orphaned" | "noop";
  readonly props?: Record<string, unknown> | undefined;
  readonly state?: { readonly props?: Record<string, unknown> | undefined } | undefined;
}

export interface StructuredPlanLike {
  readonly resources: Readonly<Record<string, StructuredPlanResourceNode>>;
  readonly deletions?: Readonly<Record<string, StructuredPlanResourceNode | undefined>> | undefined;
  readonly actions?: Readonly<Record<string, { readonly action: string } | undefined>> | undefined;
}

export interface StructuredPlanGuardResult {
  readonly ok: boolean;
  readonly evaluatedCount: number;
  readonly consumedExceptions: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<string>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const assertValidNativeNode = (
  label: string,
  node: unknown,
  allowedActions: ReadonlySet<string>,
): void => {
  if (!isPlainObject(node)) {
    throw new Error(`Unexpected Alchemy native plan node at ${label}: expected object.`);
  }
  const resource = node.resource;
  if (
    !isPlainObject(resource) ||
    typeof resource.LogicalId !== "string" ||
    resource.LogicalId.length === 0 ||
    typeof resource.Type !== "string" ||
    resource.Type.length === 0
  ) {
    throw new Error(
      `Unexpected Alchemy native plan resource shape at ${label}: missing string LogicalId/Type.`,
    );
  }
  if (typeof node.action !== "string" || !allowedActions.has(node.action)) {
    throw new Error(
      `Unexpected Alchemy native plan action at ${label}: ${JSON.stringify(node.action)}.`,
    );
  }
};

/**
 * Pins the exact `@internal` `snapshot.native` (`Plan`) shape from `alchemy@2.0.0-beta.85`:
 * requires `resources`, `deletions`, `actions`, `actionDeletions`, `cycleMembers`, and `output`,
 * and fails closed on any unknown top-level key or malformed node.
 */
export function assertValidNativePlanShape(native: unknown): StructuredPlanLike {
  if (!isPlainObject(native)) {
    throw new Error("Unexpected Alchemy native plan shape: expected plain object.");
  }
  const unknownKeys = Object.keys(native).filter((key) => !ALLOWED_NATIVE_PLAN_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `Unexpected Alchemy native plan shape: unknown top-level key(s) ${JSON.stringify(unknownKeys)} (check pinned alchemy version).`,
    );
  }
  if (!isPlainObject(native.resources)) {
    throw new Error(
      "Unexpected Alchemy native plan shape: missing or invalid `resources` map (check pinned alchemy version).",
    );
  }
  if (!isPlainObject(native.deletions)) {
    throw new Error(
      "Unexpected Alchemy native plan shape: missing or invalid `deletions` map (check pinned alchemy version).",
    );
  }
  if (!isPlainObject(native.actions)) {
    throw new Error(
      "Unexpected Alchemy native plan shape: missing or invalid `actions` map (check pinned alchemy version).",
    );
  }
  if (!isPlainObject(native.actionDeletions)) {
    throw new Error(
      "Unexpected Alchemy native plan shape: missing or invalid `actionDeletions` map (check pinned alchemy version).",
    );
  }
  if (!(native.cycleMembers instanceof Set)) {
    throw new Error("Unexpected Alchemy native plan shape: missing or invalid `cycleMembers` Set.");
  }
  if (!("output" in native)) {
    throw new Error("Unexpected Alchemy native plan shape: missing `output` property.");
  }
  if (native.selectedFqns !== undefined && !(native.selectedFqns instanceof Set)) {
    throw new Error("Unexpected Alchemy native plan shape: `selectedFqns` must be a Set.");
  }
  if (
    native.defaultMode !== undefined &&
    native.defaultMode !== "live" &&
    native.defaultMode !== "local"
  ) {
    throw new Error(
      `Unexpected Alchemy native plan shape: invalid defaultMode ${JSON.stringify(native.defaultMode)}.`,
    );
  }
  if (native.destroy !== undefined && typeof native.destroy !== "boolean") {
    throw new Error("Unexpected Alchemy native plan shape: `destroy` must be a boolean.");
  }

  for (const [key, node] of Object.entries(native.resources)) {
    assertValidNativeNode(`resources.${key}`, node, VALID_RESOURCE_ACTIONS);
  }
  for (const [key, node] of Object.entries(native.deletions)) {
    if (node !== undefined) {
      assertValidNativeNode(`deletions.${key}`, node, VALID_DELETION_ACTIONS);
    }
  }
  for (const [key, node] of Object.entries(native.actions)) {
    if (
      !isPlainObject(node) ||
      typeof node.action !== "string" ||
      !VALID_ACTION_APPLY_ACTIONS.has(node.action)
    ) {
      throw new Error(`Unexpected Alchemy native plan action node at actions.${key}.`);
    }
  }
  for (const [key, node] of Object.entries(native.actionDeletions)) {
    if (
      node !== undefined &&
      (!isPlainObject(node) ||
        typeof node.action !== "string" ||
        !VALID_ACTION_DELETE_ACTIONS.has(node.action))
    ) {
      throw new Error(
        `Unexpected Alchemy native plan actionDeletion node at actionDeletions.${key}.`,
      );
    }
  }
  return native as unknown as StructuredPlanLike;
}

/**
 * Evaluates Alchemy's in-memory `Plan` object (`snapshot.native`) right before `Alchemist.apply`.
 * Classifies every resource strictly by provider `resource.Type`, fails closed on unclassified
 * types and all billed-resource mutations, and requires exact `LogicalId:action` overrides.
 */
export function checkStructuredAlchemyPlan(
  plan: StructuredPlanLike,
  options: { readonly allowlist?: ReadonlySet<string> } = {},
): StructuredPlanGuardResult {
  const allowlist = options.allowlist ?? new Set<string>();
  const violations: Array<string> = [];
  const consumedExceptions = new Set<string>();

  for (const entry of allowlist) {
    if (!ALLOWLIST_PAIR_PATTERN.test(entry)) {
      violations.push(
        `Invalid plan exception ${JSON.stringify(entry)}: expected exact "LogicalId:action" pair.`,
      );
    }
  }

  const nodes: Array<StructuredPlanResourceNode> = [
    ...Object.values(plan.resources),
    ...Object.values(plan.deletions ?? {}).filter(
      (node): node is StructuredPlanResourceNode => node !== undefined,
    ),
  ];

  if (nodes.length === 0) {
    violations.push("Alchemy plan contained 0 resource nodes; refusing to deploy.");
  }

  for (const node of nodes) {
    const { LogicalId: logicalId, Type: resourceType } = node.resource;
    const action = node.action;
    if (action === "noop") continue;

    const classification = Object.hasOwn(RESOURCE_TYPE_CLASSIFICATION, resourceType)
      ? RESOURCE_TYPE_CLASSIFICATION[resourceType]
      : undefined;
    const key = `${logicalId}:${action}`;

    if (classification === undefined) {
      if (allowlist.has(key)) {
        consumedExceptions.add(key);
        continue;
      }
      violations.push(
        `Unclassified resource type ${JSON.stringify(resourceType)} on [${logicalId}] (${action}); classify it in RESOURCE_TYPE_CLASSIFICATION or pass exact per-run exception ${JSON.stringify(key)}.`,
      );
      continue;
    }

    if (classification === "routine-mutable") {
      continue;
    }

    if (classification === "billed-protected") {
      if (ALL_MUTATION_ACTIONS.has(action)) {
        if (allowlist.has(key)) {
          consumedExceptions.add(key);
        } else {
          violations.push(
            `Disallowed ${action} on billed/protected ${resourceType} [${logicalId}] (pass exact per-run exception ${JSON.stringify(key)} only after maintainer approval and live SKU check).`,
          );
        }
      }
      continue;
    }

    if (classification === "destructive-guarded" && GUARDED_BLOCKED_ACTIONS.has(action)) {
      if (allowlist.has(key)) {
        consumedExceptions.add(key);
      } else {
        violations.push(
          `Disallowed ${action} on guarded ${resourceType} [${logicalId}] (pass exact per-run exception ${JSON.stringify(key)} only after maintainer approval).`,
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    evaluatedCount: nodes.length,
    consumedExceptions: [...consumedExceptions].sort(),
    violations,
  };
}

export interface ParsedPlanEntry {
  readonly kind: "resource" | "binding" | "task";
  readonly resourceId: string;
  readonly action:
    | "create"
    | "update"
    | "adopted"
    | "replace"
    | "delete"
    | "orphaned"
    | "noop"
    | "unbind"
    | "run"
    | "drop";
}

export interface ParsedPlanSummary {
  readonly create: number;
  readonly update: number;
  readonly adopted: number;
  readonly replace: number;
  readonly delete: number;
  readonly orphaned: number;
  readonly bindingChanges: number;
  readonly tasks: number;
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;]*m/gu;
const PLAN_SUMMARY_LINE_PATTERN = /INFO:\s+Plan:\s+(.+)$/;
const PLAN_TASK_LINE_PATTERN = /INFO:\s+\[([^\]]+)\]\s+(run|drop)\s+\[action\]\s*$/i;
const PLAN_RESOURCE_OR_BINDING_LINE_PATTERN =
  /INFO:\s+\[([^\]]+)\]\s+(create|update|adopted|replace|delete|orphaned|noop|unbind)(?:\s+\([^)]+\))*\s*$/i;
const INFO_LINE_PATTERN = /INFO:\s*(.*)$/;

const BILLED_PLANETSCALE_RESOURCE_PATTERN = /(?:^|\/)(?:Relay)?Postgres(?:Database|Branch)$/i;
const AXIOM_DATASET_RESOURCE_PATTERN =
  /(?:^|\/)(?:RelayTracesDataset|MobileLogsDataset|MobileMetricsDataset)$|Dataset$/i;
const DESTRUCTIVE_GUARDED_RESOURCE_PATTERN = /(?:Hyperdrive|LogicalDatabase)$/i;

export interface PlanGuardResult {
  readonly ok: boolean;
  readonly summary?: ParsedPlanSummary | undefined;
  readonly entries: ReadonlyArray<ParsedPlanEntry>;
  readonly consumedExceptions: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<string>;
}

function parseSummaryClauses(
  summaryText: string,
):
  | { readonly ok: true; readonly summary: ParsedPlanSummary }
  | { readonly ok: false; readonly error: string } {
  const counts = {
    create: 0,
    update: 0,
    adopted: 0,
    replace: 0,
    delete: 0,
    orphaned: 0,
    bindingChanges: 0,
    tasks: 0,
  };
  const trimmedSummary = summaryText.trim();
  if (/^no changes\.?$/i.test(trimmedSummary)) {
    return { ok: true, summary: counts };
  }
  const clauses = trimmedSummary
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (clauses.length === 0) {
    return { ok: false, error: `Empty Alchemy plan summary: ${JSON.stringify(summaryText)}` };
  }
  for (const clause of clauses) {
    let match: RegExpExecArray | null;
    if ((match = /^(\d+)\s+to\s+create$/i.exec(clause))) {
      counts.create += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+update$/i.exec(clause))) {
      counts.update += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+adopted$/i.exec(clause))) {
      counts.adopted += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+replace$/i.exec(clause))) {
      counts.replace += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+delete$/i.exec(clause))) {
      counts.delete += Number(match[1]);
    } else if ((match = /^(\d+)\s+to\s+orphaned$/i.exec(clause))) {
      counts.orphaned += Number(match[1]);
    } else if ((match = /^(\d+)\s+binding\s+changes?$/i.exec(clause))) {
      counts.bindingChanges += Number(match[1]);
    } else if ((match = /^(\d+)\s+tasks?$/i.exec(clause))) {
      counts.tasks += Number(match[1]);
    } else {
      return {
        ok: false,
        error: `Unrecognized Alchemy plan summary clause: ${JSON.stringify(clause)}`,
      };
    }
  }
  return { ok: true, summary: counts };
}

export function checkRelayAlchemyPlan(
  planOutput: string,
  options: { readonly allowlist?: ReadonlySet<string> } = {},
): PlanGuardResult {
  const allowlist = options.allowlist ?? new Set<string>();
  const lines = planOutput.replace(ANSI_ESCAPE_PATTERN, "").split(/\r?\n/u);
  const summaryIndices: Array<number> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (PLAN_SUMMARY_LINE_PATTERN.test(lines[i]!)) {
      summaryIndices.push(i);
    }
  }
  if (summaryIndices.length === 0) {
    return {
      ok: false,
      entries: [],
      consumedExceptions: [],
      violations: [
        "Alchemy plan output did not include a recognized 'INFO: Plan: ...' summary line; refusing to deploy.",
      ],
    };
  }
  if (summaryIndices.length > 1) {
    return {
      ok: false,
      entries: [],
      consumedExceptions: [],
      violations: [
        `Alchemy plan output contained ${summaryIndices.length} 'INFO: Plan:' summary blocks; exactly 1 is allowed.`,
      ],
    };
  }

  const summaryIndex = summaryIndices[0]!;
  const summaryMatch = PLAN_SUMMARY_LINE_PATTERN.exec(lines[summaryIndex]!)!;
  const parsedSummary = parseSummaryClauses(summaryMatch[1]!);
  if (!parsedSummary.ok) {
    return {
      ok: false,
      entries: [],
      consumedExceptions: [],
      violations: [parsedSummary.error],
    };
  }
  const summary = parsedSummary.summary;

  const entries: Array<ParsedPlanEntry> = [];
  const violations: Array<string> = [];
  const consumedExceptions = new Set<string>();

  for (const entry of allowlist) {
    if (!ALLOWLIST_PAIR_PATTERN.test(entry)) {
      violations.push(
        `Invalid plan exception ${JSON.stringify(entry)}: expected exact "LogicalId:action" pair.`,
      );
    }
  }

  let currentResourceId: string | undefined;
  let sawBlankAfterPlan = false;

  for (let i = summaryIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      sawBlankAfterPlan = true;
      continue;
    }
    const infoMatch = INFO_LINE_PATTERN.exec(line);
    if (infoMatch && infoMatch[1]!.trim().length === 0) {
      sawBlankAfterPlan = true;
      continue;
    }
    if (sawBlankAfterPlan) {
      violations.push(
        `Unexpected content after blank line following Alchemy plan block: ${JSON.stringify(line)}`,
      );
      continue;
    }
    if (!infoMatch) {
      violations.push(`Unrecognized non-INFO line in Alchemy plan body: ${JSON.stringify(line)}`);
      continue;
    }

    const taskMatch = PLAN_TASK_LINE_PATTERN.exec(line);
    if (taskMatch) {
      entries.push({
        kind: "task",
        resourceId: taskMatch[1]!,
        action: taskMatch[2]!.toLowerCase() as "run" | "drop",
      });
      continue;
    }

    const resourceMatch = PLAN_RESOURCE_OR_BINDING_LINE_PATTERN.exec(line);
    if (!resourceMatch) {
      violations.push(`Unrecognized Alchemy plan entry line: ${JSON.stringify(line)}`);
      continue;
    }
    const resourceId = resourceMatch[1]!;
    const action = resourceMatch[2]!.toLowerCase() as ParsedPlanEntry["action"];
    const isBinding =
      action === "unbind" ||
      (currentResourceId !== undefined && resourceId.startsWith(`${currentResourceId}/`));
    if (isBinding) {
      entries.push({ kind: "binding", resourceId, action });
    } else {
      currentResourceId = resourceId;
      entries.push({ kind: "resource", resourceId, action });
    }
  }

  if (entries.length === 0) {
    violations.push("Alchemy plan contained 0 parsed resource entries; refusing to deploy.");
  }

  const parsedCounts = {
    create: 0,
    update: 0,
    adopted: 0,
    replace: 0,
    delete: 0,
    orphaned: 0,
    bindingChanges: 0,
    tasks: 0,
  };
  for (const entry of entries) {
    if (entry.kind === "task") {
      parsedCounts.tasks += 1;
    } else if (entry.kind === "binding") {
      if (entry.action !== "noop") {
        parsedCounts.bindingChanges += 1;
      }
    } else if (entry.action === "create") {
      parsedCounts.create += 1;
    } else if (entry.action === "update") {
      parsedCounts.update += 1;
    } else if (entry.action === "adopted") {
      parsedCounts.adopted += 1;
    } else if (entry.action === "replace") {
      parsedCounts.replace += 1;
    } else if (entry.action === "delete") {
      parsedCounts.delete += 1;
    } else if (entry.action === "orphaned") {
      parsedCounts.orphaned += 1;
    }
  }

  for (const [label, expected, actual] of [
    ["create", summary.create, parsedCounts.create],
    ["update", summary.update, parsedCounts.update],
    ["adopted", summary.adopted, parsedCounts.adopted],
    ["replace", summary.replace, parsedCounts.replace],
    ["delete", summary.delete, parsedCounts.delete],
    ["orphaned", summary.orphaned, parsedCounts.orphaned],
    ["binding change", summary.bindingChanges, parsedCounts.bindingChanges],
    ["task", summary.tasks, parsedCounts.tasks],
  ] as const) {
    if (expected !== actual) {
      violations.push(
        `Plan summary reported ${expected} ${label}(s) but parsed ${actual} ${label} entry(ies).`,
      );
    }
  }

  for (const { kind, resourceId, action } of entries) {
    if (kind !== "resource") continue;
    const isBilledPlanetscale = BILLED_PLANETSCALE_RESOURCE_PATTERN.test(resourceId);
    const isAxiomDataset = AXIOM_DATASET_RESOURCE_PATTERN.test(resourceId);
    const isDestructiveGuarded = DESTRUCTIVE_GUARDED_RESOURCE_PATTERN.test(resourceId);

    const disallowed =
      ((isBilledPlanetscale || isAxiomDataset) && ALL_MUTATION_ACTIONS.has(action)) ||
      (isDestructiveGuarded && GUARDED_BLOCKED_ACTIONS.has(action));

    if (disallowed) {
      const key = `${resourceId}:${action}`;
      if (allowlist.has(key)) {
        consumedExceptions.add(key);
      } else {
        violations.push(
          `Disallowed ${action} on protected resource [${resourceId}] (pass exact per-run exception ${JSON.stringify(key)} only after maintainer approval).`,
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    summary,
    entries,
    consumedExceptions: [...consumedExceptions].sort(),
    violations,
  };
}

function main(): void {
  const [command, stageOrFile, maybeFile] = process.argv.slice(2);
  if (command === "validate-config") {
    const result = validateRelayDeployConfig(stageOrFile ?? "", process.env);
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`::error::${error}`);
      }
      process.exit(1);
    }
    console.log(`Papilot relay deploy config validated for stage "${stageOrFile}".`);
    return;
  }

  if (command === "check-plan") {
    const planPath = maybeFile ?? stageOrFile;
    const planText = planPath
      ? NodeFS.readFileSync(planPath, "utf8")
      : NodeFS.readFileSync(0, "utf8");
    const parsedAllowlist = parsePlanAllowlist(process.env.PAPILOT_RELAY_ALLOW_PLAN_MUTATIONS);
    if (!parsedAllowlist.ok) {
      for (const error of parsedAllowlist.errors) {
        console.error(`::error::${error}`);
      }
      process.exit(1);
    }
    const result = checkRelayAlchemyPlan(planText, { allowlist: parsedAllowlist.allowlist });
    for (const exception of result.consumedExceptions) {
      console.log(`Consumed per-run plan exception: ${exception}`);
    }
    if (!result.ok) {
      for (const violation of result.violations) {
        console.error(`::error::${violation}`);
      }
      process.exit(1);
    }
    console.log(
      `Alchemy plan guard passed (${result.entries.length} planned entries, 0 disallowed mutations).`,
    );
    return;
  }

  console.error(
    "Usage:\n  node infra/relay/scripts/relay-deploy-guards.ts validate-config <prod|staging>\n  node infra/relay/scripts/relay-deploy-guards.ts check-plan <plan-output-file>",
  );
  process.exit(2);
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  main();
}
