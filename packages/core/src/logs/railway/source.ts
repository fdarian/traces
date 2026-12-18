import { Effect } from 'effect';
import { type ProviderError, ProviderNotFound } from '../errors.js';
import type {
  Cursor,
  DeploymentPage,
  DeploymentQuery,
  LogPage,
  LogQuery,
  LogRecord,
  RailwayTarget,
} from '../model.js';
import { floorMs, levelAllowed } from '../normalize.js';
import type { LogSource } from '../source.js';
import type { RailwayClient } from './client.js';
import {
  grepFilter,
  httpStatusFilter,
  joinFilter,
  levelFilter,
} from './filters.js';
import {
  mapRailwayDeployment,
  mapRailwayHttpLog,
  mapRailwayLog,
  PROVIDER,
} from './normalize.js';
import { pageRailwayWidening, type TimeCursor } from './paging.js';
import {
  BUILD_LOGS_QUERY,
  DEPLOYMENT_LOGS_QUERY,
  DEPLOYMENTS_QUERY,
  ENVIRONMENT_LOGS_QUERY,
  HTTP_LOGS_QUERY,
  PROJECT_QUERY,
} from './queries.js';
import {
  BuildLogsData,
  DeploymentLogsData,
  DeploymentsData,
  EnvironmentLogsData,
  HttpLogsData,
  ProjectData,
} from './schema.js';

export const RAILWAY_RETENTION_NOTE =
  'Railway keeps logs for 3 days (Free), 7 days (Hobby) or 30 days (Pro); older logs are gone, so an empty result past that window is not evidence of "no errors".';

interface NamedEdge {
  readonly node: { readonly id: string; readonly name: string };
}

/** An id is unambiguous, so it wins over a name that happens to equal another entry's id. */
const findByIdOrName = (
  edges: ReadonlyArray<NamedEdge>,
  reference: string,
): NamedEdge | undefined =>
  edges.find((edge) => edge.node.id === reference) ??
  edges.find((edge) => edge.node.name === reference);

/** The listed service a reference (id or name) points at; the lookup `makeRailwaySource` uses. */
export const findRailwayService = (
  services: ReadonlyArray<NamedEdge['node']>,
  reference: string,
) =>
  findByIdOrName(
    services.map((node) => ({ node })),
    reference,
  )?.node;

const describeNamed = (edges: ReadonlyArray<NamedEdge>): string =>
  edges.map((edge) => `${edge.node.name} (${edge.node.id})`).join(', ');

const fetchProject = (client: RailwayClient, projectId: string) =>
  Effect.gen(function* () {
    const data = yield* client.query(
      'project',
      PROJECT_QUERY,
      { id: projectId },
      ProjectData,
    );
    const project = data.project;
    if (project === null) {
      return yield* new ProviderNotFound({
        provider: PROVIDER,
        what: `project ${projectId}`,
        hint: 'check `project` in the config',
      });
    }
    return project;
  });

type RailwayProject = Effect.Success<ReturnType<typeof fetchProject>>;

const findEnvironment = (
  project: RailwayProject,
  projectId: string,
  reference: string,
) =>
  Effect.gen(function* () {
    const environment = findByIdOrName(project.environments.edges, reference);
    if (environment === undefined) {
      return yield* new ProviderNotFound({
        provider: PROVIDER,
        what: `environment "${reference}" in project ${projectId}`,
        hint: `available environments: ${describeNamed(project.environments.edges)}`,
      });
    }
    return environment.node.id;
  });

/** The environment id behind an id or name, the lookup Railway services use. */
export const resolveRailwayEnvironmentId = (
  client: RailwayClient,
  projectId: string,
  environment: string,
) =>
  fetchProject(client, projectId).pipe(
    Effect.flatMap((project) =>
      findEnvironment(project, projectId, environment),
    ),
  );

export const makeRailwaySource = (
  target: RailwayTarget,
  client: RailwayClient,
) =>
  Effect.gen(function* () {
    const query = client.query;

    const ids = yield* Effect.cached(
      Effect.gen(function* () {
        const project = yield* fetchProject(client, target.project);
        const service = findByIdOrName(
          project.services.edges,
          target.serviceName,
        );
        if (service === undefined) {
          return yield* new ProviderNotFound({
            provider: PROVIDER,
            what: `service "${target.serviceName}" in project ${target.project}`,
            hint: `available services: ${describeNamed(project.services.edges)}`,
          });
        }
        const environmentId = yield* findEnvironment(
          project,
          target.project,
          target.environment,
        );
        return {
          serviceId: service.node.id,
          environmentId,
        };
      }),
    );

    const deployments = (
      input: DeploymentQuery,
    ): Effect.Effect<DeploymentPage, ProviderError> =>
      Effect.gen(function* () {
        const resolved = yield* ids;
        const after =
          input.cursor?.kind === 'railway-relay'
            ? input.cursor.after
            : undefined;
        const data = yield* query(
          'deployments',
          DEPLOYMENTS_QUERY,
          {
            after,
            p: target.project,
            e: resolved.environmentId,
            s: resolved.serviceId,
            first: input.limit,
          },
          DeploymentsData,
        );
        const endCursor = data.deployments.pageInfo.endCursor;
        return {
          deployments: data.deployments.edges.map((edge) =>
            mapRailwayDeployment(edge.node, target),
          ),
          ...(data.deployments.pageInfo.hasNextPage &&
          endCursor !== null &&
          endCursor !== undefined
            ? { next: { kind: 'railway-relay' as const, after: endCursor } }
            : {}),
        };
      });

    const resolveDeploymentId = (requested: string | undefined) =>
      Effect.gen(function* () {
        if (requested !== undefined && requested !== 'latest') return requested;
        let cursor: DeploymentQuery['cursor'];
        do {
          const page = yield* deployments({ limit: 10, cursor });
          const latest = page.deployments.find(
            (deployment) => deployment.rawStatus !== 'SKIPPED',
          );
          if (latest !== undefined) return latest.id;
          cursor = page.next;
        } while (cursor !== undefined);
        return yield* new ProviderNotFound({
          provider: PROVIDER,
          what: `a deployment of ${target.service} in ${target.environment}`,
          hint: 'run `traces deploys` to see what exists',
        });
      });

    const timeCursor = (input: LogQuery): TimeCursor | undefined =>
      input.cursor?.kind === 'railway-time' ? input.cursor : undefined;

    const windowStart = (input: LogQuery, cursor: TimeCursor | undefined) =>
      cursor === undefined ? input.since?.getTime() : cursor.since;

    const finish = (
      input: LogQuery,
      records: ReadonlyArray<LogRecord>,
      next: Cursor | undefined,
    ): LogPage => ({
      records: records.filter((record) => levelAllowed(input.levels, record)),
      ...(next === undefined ? {} : { next }),
    });

    const logs = (input: LogQuery): Effect.Effect<LogPage, ProviderError> =>
      Effect.gen(function* () {
        const cursor = timeCursor(input);
        const since = windowStart(input, cursor);
        const filter = joinFilter([
          levelFilter(input.levels),
          grepFilter(input.grep),
        ]);
        if (input.deploymentId !== undefined) {
          const deploymentId = yield* resolveDeploymentId(input.deploymentId);
          const endDate =
            cursor !== undefined
              ? new Date(floorMs(cursor.before) + 1).toISOString()
              : input.until?.toISOString();
          const page = yield* pageRailwayWidening({
            fetch: (fetchLimit) =>
              query(
                'deploymentLogs',
                DEPLOYMENT_LOGS_QUERY,
                {
                  d: deploymentId,
                  f: filter,
                  s:
                    since === undefined
                      ? undefined
                      : new Date(since).toISOString(),
                  e: endDate,
                  l: fetchLimit,
                },
                DeploymentLogsData,
              ).pipe(Effect.map((data) => data.deploymentLogs)),
            timestamp: (row) => row.timestamp,
            key: (row) => row.message,
            limit: input.limit,
            since,
            cursor,
          });
          return finish(
            input,
            page.kept.map((row) =>
              mapRailwayLog(row, {
                target,
                source: 'runtime',
                deploymentId,
              }),
            ),
            page.next,
          );
        }
        const resolved = yield* ids;
        const anchor =
          cursor !== undefined
            ? cursor.before
            : (input.until ?? new Date()).toISOString();
        const page = yield* pageRailwayWidening({
          fetch: (fetchLimit) =>
            query(
              'environmentLogs',
              ENVIRONMENT_LOGS_QUERY,
              {
                e: resolved.environmentId,
                f: joinFilter([`@service:${resolved.serviceId}`, filter]),
                a: anchor,
                b:
                  since === undefined
                    ? undefined
                    : new Date(since).toISOString(),
                l: fetchLimit,
              },
              EnvironmentLogsData,
            ).pipe(Effect.map((data) => data.environmentLogs)),
          timestamp: (row) => row.timestamp,
          key: (row) => row.message,
          limit: input.limit,
          since,
          cursor,
        });
        return finish(
          input,
          page.kept.map((row) =>
            mapRailwayLog(row, { target, source: 'runtime' }),
          ),
          page.next,
        );
      });

    const buildLogs = (
      input: LogQuery,
    ): Effect.Effect<LogPage, ProviderError> =>
      Effect.gen(function* () {
        const cursor = timeCursor(input);
        const since = windowStart(input, cursor);
        const deploymentId = yield* resolveDeploymentId(input.deploymentId);
        const endDate =
          cursor !== undefined
            ? new Date(floorMs(cursor.before) + 1).toISOString()
            : input.until?.toISOString();
        const page = yield* pageRailwayWidening({
          fetch: (fetchLimit) =>
            query(
              'buildLogs',
              BUILD_LOGS_QUERY,
              {
                d: deploymentId,
                f: joinFilter([
                  levelFilter(input.levels),
                  grepFilter(input.grep),
                ]),
                s:
                  since === undefined
                    ? undefined
                    : new Date(since).toISOString(),
                e: endDate,
                l: fetchLimit,
              },
              BuildLogsData,
            ).pipe(Effect.map((data) => data.buildLogs)),
          timestamp: (row) => row.timestamp,
          key: (row) => row.message,
          limit: input.limit,
          since,
          cursor,
        });
        return finish(
          input,
          page.kept.map((row) =>
            mapRailwayLog(row, { target, source: 'build', deploymentId }),
          ),
          page.next,
        );
      });

    const httpLogs = (input: LogQuery): Effect.Effect<LogPage, ProviderError> =>
      Effect.gen(function* () {
        const cursor = timeCursor(input);
        const since = windowStart(input, cursor);
        const deploymentId = yield* resolveDeploymentId(input.deploymentId);
        const anchor =
          cursor !== undefined
            ? cursor.before
            : (input.until ?? new Date()).toISOString();
        const page = yield* pageRailwayWidening({
          fetch: (fetchLimit) =>
            query(
              'httpLogs',
              HTTP_LOGS_QUERY,
              {
                d: deploymentId,
                f: joinFilter([
                  httpStatusFilter(input.levels),
                  grepFilter(input.grep),
                ]),
                a: anchor,
                b:
                  since === undefined
                    ? undefined
                    : new Date(since).toISOString(),
                l: fetchLimit,
              },
              HttpLogsData,
            ).pipe(Effect.map((data) => data.httpLogs)),
          timestamp: (row) => row.timestamp,
          key: (row) => row.requestId,
          limit: input.limit,
          since,
          cursor,
        });
        return finish(
          input,
          page.kept.map((row) =>
            mapRailwayHttpLog(row, { target, deploymentId }),
          ),
          page.next,
        );
      });

    const source: LogSource = {
      provider: PROVIDER,
      retentionNote: RAILWAY_RETENTION_NOTE,
      logs,
      httpLogs,
      buildLogs,
      deployments,
      resolveDeploymentId,
    };
    return source;
  });
