import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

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

const decodeBooleanLiteral = Schema.decodeUnknownEffect(Schema.Literals(["true", "false"]));

export interface RelayAxiomDatasetSharingConfig {
  /** Whether this stage references prod's 3 Axiom datasets instead of creating its own. */
  readonly useProdDatasetRefs: boolean;
  /**
   * Stage identifier used to tag telemetry (`deployment.environment` / `deployment.environment.name`)
   * and filter Axiom views, monitors, and dashboards when prod's datasets are shared across stages.
   * `undefined` when `RELAY_AXIOM_SHARE_PROD_DATASETS` is unset/false so upstream behavior is unchanged.
   */
  readonly sharedDatasetStage: string | undefined;
}

/**
 * Enables prod-owned shared Axiom datasets when `RELAY_AXIOM_SHARE_PROD_DATASETS=true`
 * (defaults to `false` to preserve upstream behavior).
 */
export const relayAxiomDatasetSharingConfig = Effect.fn("relayAxiomDatasetSharingConfig")(
  function* (stage: string): Effect.fn.Return<RelayAxiomDatasetSharingConfig, Config.ConfigError> {
    const raw = yield* optionalTrimmedStringConfig("RELAY_AXIOM_SHARE_PROD_DATASETS");
    const enabled = Option.isSome(raw)
      ? yield* decodeBooleanLiteral(raw.value.toLowerCase()).pipe(
          Effect.map((value) => value === "true"),
          Effect.mapError((error) => new Config.ConfigError(error)),
        )
      : false;
    return {
      useProdDatasetRefs: stage !== "prod" && enabled,
      sharedDatasetStage: enabled ? stage : undefined,
    };
  },
);

const escapeAplString = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");

export const AXIOM_DEPLOYMENT_ENVIRONMENT_EXTEND = [
  `| extend _resCustom = column_ifexists('resource.custom', dynamic({})), _attrCustom = column_ifexists('attributes.custom', dynamic({}))`,
  `| extend deploymentEnvironment = case(`,
  `    isnotempty(tostring(column_ifexists('resource.deployment.environment.name', ''))), tostring(column_ifexists('resource.deployment.environment.name', '')),`,
  `    isnotempty(tostring(_resCustom['deployment.environment.name'])), tostring(_resCustom['deployment.environment.name']),`,
  `    isnotempty(tostring(column_ifexists('resource.deployment.environment', ''))), tostring(column_ifexists('resource.deployment.environment', '')),`,
  `    isnotempty(tostring(_resCustom['deployment.environment'])), tostring(_resCustom['deployment.environment']),`,
  `    isnotempty(tostring(_resCustom['alchemy.stage'])), tostring(_resCustom['alchemy.stage']),`,
  `    isnotempty(tostring(column_ifexists('attributes.deployment.environment.name', ''))), tostring(column_ifexists('attributes.deployment.environment.name', '')),`,
  `    isnotempty(tostring(_attrCustom['deployment.environment.name'])), tostring(_attrCustom['deployment.environment.name']),`,
  `    isnotempty(tostring(column_ifexists('attributes.deployment.environment', ''))), tostring(column_ifexists('attributes.deployment.environment', '')),`,
  `    isnotempty(tostring(_attrCustom['deployment.environment'])), tostring(_attrCustom['deployment.environment']),`,
  `    ''`,
  `  )`,
].join("\n");

export const axiomStageDatasetSource = (dataset: string, stageFilter?: string): string => {
  const source = `['${escapeAplString(dataset)}']`;
  if (stageFilter === undefined) return source;
  const escapedStage = escapeAplString(stageFilter);
  // Owner stage (`prod`) accepts `prod`/`production` (including `releaseResource.ts`'s
  // `deployment.environment.name = "production"`) plus untagged prod-only producers, while
  // strictly excluding any record tagged with another stage (`staging`, `development`, etc.).
  const predicate =
    stageFilter === "prod"
      ? `deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)`
      : `deploymentEnvironment == '${escapedStage}'`;
  return [source, AXIOM_DEPLOYMENT_ENVIRONMENT_EXTEND, `| where ${predicate}`].join("\n");
};

export const scopeAplQueryToStage = (
  query: string,
  dataset: string,
  stageFilter?: string,
): string => {
  if (stageFilter === undefined) return query;
  const prefix = `['${escapeAplString(dataset)}']`;
  return query.startsWith(prefix)
    ? `${axiomStageDatasetSource(dataset, stageFilter)}${query.slice(prefix.length)}`
    : query;
};

export const relayRecentSpansQuery = (dataset: string, stageFilter?: string): string => {
  if (stageFilter === undefined) {
    return [
      `['${escapeAplString(dataset)}']`,
      `| where isnotnull(span_id) or isnotnull(trace_id)`,
      `| extend requestMethod = column_ifexists('attributes.http.request.method', ''), path = column_ifexists('attributes.url.path', ''), endpoint = column_ifexists('attributes.http.route', ''), statusCode = column_ifexists('attributes.http.response.status_code', 0), customAttributes = column_ifexists('attributes.custom', dynamic({}))`,
      `| extend userId = customAttributes['user']['id']`,
      `| project _time, name, trace_id, span_id, duration, requestMethod, path, statusCode, endpoint, userId`,
      `| order by _time desc`,
      `| limit 200`,
    ].join("\n");
  }
  return [
    axiomStageDatasetSource(dataset, stageFilter),
    `| where isnotnull(span_id) or isnotnull(trace_id)`,
    `| extend requestMethod = column_ifexists('attributes.http.request.method', ''), path = column_ifexists('attributes.url.path', ''), endpoint = column_ifexists('attributes.http.route', ''), statusCode = column_ifexists('attributes.http.response.status_code', 0), customAttributes = column_ifexists('attributes.custom', dynamic({}))`,
    `| extend userId = customAttributes['user']['id']`,
    `| project _time, deploymentEnvironment, name, trace_id, span_id, duration, requestMethod, path, statusCode, endpoint, userId`,
    `| order by _time desc`,
    `| limit 200`,
  ].join("\n");
};

export const withDeploymentEnvironmentSpanAttribute =
  (deploymentEnvironment: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    deploymentEnvironment === undefined
      ? effect
      : Effect.flatMap(Effect.tracer, (tracer) =>
          effect.pipe(
            Effect.withTracer(
              Tracer.make({
                span: (options) => {
                  const span = tracer.span(options);
                  span.attribute("deployment.environment", deploymentEnvironment);
                  span.attribute("deployment.environment.name", deploymentEnvironment);
                  return span;
                },
                ...(tracer.context ? { context: tracer.context } : {}),
              }),
            ),
          ),
        );
