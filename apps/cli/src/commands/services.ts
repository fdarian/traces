import { homedir } from 'node:os';
import { TraceBackendUnauthorized } from '@traces/core';
import { Cause, Config, Console, Effect, Option } from 'effect';
import { Command } from 'effect/cli';
import {
  type AuthStatus,
  railwayAuthStatus,
  vercelAuthStatus,
} from '#/auth-status.ts';
import {
  groupProviders,
  type HeaderStatus,
  renderServices,
  type SecretStatus,
  type ServiceEntry,
  type ServicesView,
  servicesDocument,
  servicesWarnings,
  type TracingCheck,
  type TracingStatus,
  tracingHeaders,
} from '#/commands/services-view.ts';
import {
  type HeaderValue,
  hasLogProvider,
  type LogServiceConfig,
  queriedServiceName,
  railwayEnvironmentFor,
  type TraceSourceConfig,
  traceSourceName,
  traceSources,
} from '#/config.ts';
import {
  causeMessage,
  outputMode,
  renderError,
  stdoutIsTerminal,
} from '#/output.ts';
import {
  buildTraceBackend,
  globalOptions,
  type RailwayClientEffect,
  type ResolvedProject,
  resolveProject,
  shareRailwayClient,
} from '#/resolve.ts';
import { keychainCantPrompt, Secrets } from '#/secrets.ts';
import { stdoutStyle } from '#/style.ts';

export const keychainStatus = (
  name: string,
): Effect.Effect<SecretStatus, never, Secrets> =>
  Secrets.use((secrets) => secrets.source(name)).pipe(
    Effect.map(
      (found): SecretStatus => ({
        status: 'present',
        store: found.store,
        shadowed: found.shadowed,
      }),
    ),
    Effect.catchTags({
      SecretMissing: () => Effect.succeed<SecretStatus>({ status: 'missing' }),
      SecretStoreError: (error) =>
        Effect.succeed<SecretStatus>({
          status: 'error',
          detail: causeMessage(error.cause),
          cantPrompt: keychainCantPrompt(error),
        }),
      SecretFileError: (error) =>
        Effect.succeed<SecretStatus>({
          status: 'error',
          detail: causeMessage(error.cause),
          cantPrompt: false,
        }),
    }),
  );

const envStatus = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Effect.map(
      (found) =>
        ({
          status:
            Option.isSome(found) && found.value !== '' ? 'present' : 'missing',
        }) as const,
    ),
  );

const headerStatus = (name: string, value: HeaderValue) => {
  if (typeof value === 'string') {
    return Effect.succeed<HeaderStatus>({ name, source: 'literal' });
  }
  if ('keychain' in value) {
    return keychainStatus(value.keychain).pipe(
      Effect.map(
        (status): HeaderStatus => ({
          name,
          source: 'keychain',
          ref: value.keychain,
          ...status,
        }),
      ),
    );
  }
  return envStatus(value.env).pipe(
    Effect.map(
      (status): HeaderStatus => ({
        name,
        source: 'env',
        ref: value.env,
        ...status,
      }),
    ),
  );
};

const CHECK_TIMEOUT_SECONDS = 5;

/** One `listServices` call per trace source; every failure becomes that source's status rather than aborting the command. */
const checkTracing = (
  resolved: ResolvedProject,
  sourceName: string,
  envFlag: Option.Option<string>,
  railwayClient: RailwayClientEffect,
) =>
  buildTraceBackend(resolved, sourceName, envFlag, railwayClient).pipe(
    Effect.flatMap((backend) => backend.listServices),
    // Building a Railway backend makes a network call, so it shares the timeout.
    Effect.timeout(`${CHECK_TIMEOUT_SECONDS} seconds`),
    Effect.map((services): TracingCheck => ({ status: 'reachable', services })),
    Effect.catch((error) =>
      Effect.succeed<TracingCheck>(
        error instanceof TraceBackendUnauthorized
          ? { status: 'unauthorized' }
          : {
              status: 'error',
              detail: Cause.isTimeoutError(error)
                ? `no answer within ${CHECK_TIMEOUT_SECONDS}s`
                : renderError(error).message,
            },
      ),
    ),
  );

const tracingStatus = (
  resolved: ResolvedProject,
  sourceName: string,
  tracing: TraceSourceConfig,
  envFlag: Option.Option<string>,
  railwayClient: RailwayClientEffect,
) => {
  const check = checkTracing(resolved, sourceName, envFlag, railwayClient);
  if (tracing.provider === 'railway') {
    return check.pipe(
      Effect.map(
        (result): TracingStatus => ({
          name: sourceName,
          provider: 'railway',
          project: tracing.project,
          environment: railwayEnvironmentFor(tracing, envFlag),
          check: result,
        }),
      ),
    );
  }
  return Effect.all({
    headers: Effect.forEach(
      Object.entries(tracing.headers ?? {}),
      ([name, value]) => headerStatus(name, value),
    ),
    check,
  }).pipe(
    Effect.map(
      (status): TracingStatus => ({
        name: sourceName,
        provider: 'jaeger',
        url: tracing.url,
        headers: status.headers,
        check: status.check,
      }),
    ),
  );
};

export const servicesOptions = { ...globalOptions };

export const servicesCommand = Command.make(
  'services',
  servicesOptions,
  (args) =>
    Effect.gen(function* () {
      const resolved = yield* resolveProject(args);
      const mode = outputMode(args.json);
      const declaredSources = traceSources(resolved.project.tracing);
      const railwayClient = yield* shareRailwayClient(resolved);
      // Built one after another: building may read the keychain.
      const tracing = yield* Effect.forEach(
        Object.entries(declaredSources),
        ([name, config]) =>
          tracingStatus(resolved, name, config, args.env, railwayClient),
      );
      const reportedBy = new Map(
        tracing.flatMap((source) =>
          source.check.status === 'reachable'
            ? [[source.name, source.check.services] as const]
            : [],
        ),
      );
      const inSource = (sourceName: string | undefined, otelService: string) =>
        sourceName === undefined
          ? undefined
          : reportedBy.get(sourceName)?.includes(otelService);
      const authCache = new Map<string, AuthStatus>();
      const services: Array<ServiceEntry> = [];
      const authChecks: Array<{
        readonly ref: LogServiceConfig;
        readonly auth: AuthStatus;
      }> = [];
      for (const [service, ref] of Object.entries(resolved.project.services)) {
        const sourceName = traceSourceName(resolved.project.tracing, ref);
        const sourceProvider =
          sourceName === undefined
            ? undefined
            : declaredSources[sourceName]?.provider;
        const queried = queriedServiceName(service, ref, sourceProvider);
        const found = inSource(sourceName, queried);
        const entry: ServiceEntry = {
          service,
          ...(hasLogProvider(ref) ? { provider: ref.provider } : {}),
          ref,
          ...(tracing.length === 0 && ref.otelService === undefined
            ? {}
            : { otelService: queried }),
          ...(sourceName === undefined ? {} : { traceSource: sourceName }),
          ...(found === undefined ? {} : { otelInSource: found }),
        };
        services.push(entry);
        if (!hasLogProvider(ref)) continue;
        const authKey =
          ref.provider === 'railway' ? `railway:${ref.project}` : 'vercel';
        let auth = authCache.get(authKey);
        if (auth === undefined) {
          auth = yield* ref.provider === 'railway'
            ? railwayAuthStatus(resolved, ref.project, railwayClient)
            : vercelAuthStatus;
          authCache.set(authKey, auth);
        }
        authChecks.push({ ref, auth });
      }
      const providers = groupProviders(authChecks);
      const secrets = yield* Secrets;
      const view: ServicesView = {
        project: resolved.projectName,
        configPath: resolved.configPath,
        configSource: resolved.configSource,
        matchedBy: resolved.matchedBy,
        home: homedir(),
        services,
        providers,
        tracing,
        warnings: servicesWarnings({
          secretsFile: secrets.filePath,
          fileStatus: yield* secrets.fileStatus,
          headers: tracing.flatMap(tracingHeaders),
          providers,
        }),
      };
      yield* Console.log(
        mode === 'json'
          ? JSON.stringify(servicesDocument(view))
          : renderServices(view, stdoutStyle(), stdoutIsTerminal()),
      );
    }),
).pipe(
  Command.withShortDescription(
    'matched project, services, provider auth status',
  ),
  Command.withDescription(
    "Show the project matched for the current directory (the repo's traces.json, else the global config), its services, whether each provider is authenticated, and the tracing setup (each trace source's URL and header secrets, each service's source and otelService) with a live reachability check of every trace source.",
  ),
  Command.withExamples([
    { command: 'traces services' },
    { command: 'traces services --project myapp --json' },
  ]),
);
