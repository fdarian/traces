import {
  type LogSource,
  makeJaegerBackend,
  makeRailwayCliClient,
  makeRailwayHttpClient,
  makeRailwaySource,
  makeRailwayTraceBackend,
  makeVercelSource,
  ProviderAuthError,
  railwayProjectLayout,
  resolveRailwayEnvironmentId,
  type ServiceTarget,
} from '@traces/core';
import { Config, Console, Effect, Option, Redacted } from 'effect';
import { Flag } from 'effect/cli';
import {
  type HeaderValue,
  hasLogProvider,
  type LogServiceConfig,
  type ProjectSettings,
  queriedServiceName,
  type RailwayServiceConfig,
  railwayEnvironmentFor,
  railwayEnvironmentOf,
  readConfig,
  resolveDefaultConfigPath,
  type SecretRef,
  type ServiceConfig,
  type TraceSourceConfig,
  traceSourceName,
  traceSources,
} from '#/config.ts';
import {
  EnvVarMissing,
  RailwayProjectLookupFailed,
  UsageError,
} from '#/errors.ts';
import {
  captureInvocation,
  resolveMatcherPaths,
  selectProject,
} from '#/project-match.ts';
import { findRepoConfig } from '#/repo-config.ts';
import {
  type SecretFileError,
  type SecretMissing,
  type SecretStoreError,
  Secrets,
} from '#/secrets.ts';
import { findVercelToken } from '#/vercel-token.ts';

export const globalOptions = {
  project: Flag.String('project').pipe(
    Flag.withDescription(
      'project from the global config; overrides cwd matching and skips the repo traces.json',
    ),
    Flag.optional,
  ),
  env: Flag.String('env').pipe(
    Flag.withDescription(
      'Railway environment name, or Vercel target (production | preview)',
    ),
    Flag.optional,
  ),
  config: Flag.String('config').pipe(
    Flag.withDescription(
      'config file (default: traces.json at the git root, else $XDG_CONFIG_HOME/traces/config.json)',
    ),
    Flag.optional,
  ),
  json: Flag.Boolean('json').pipe(
    Flag.withDescription('JSON output, one object per line, instead of text'),
    Flag.withDefault(false),
  ),
};

export interface GlobalFlags {
  readonly project: Option.Option<string>;
  readonly env: Option.Option<string>;
  readonly config: Option.Option<string>;
  readonly json: boolean;
}

export type ConfigSource = 'flag' | 'repo' | 'global';

export interface ResolvedProject {
  readonly configPath: string;
  readonly configSource: ConfigSource;
  readonly projectName: string;
  readonly matchedBy: 'flag' | 'path' | 'git' | 'repo';
  readonly project: ProjectSettings;
}

const resolveFromFile = (
  flags: GlobalFlags,
  configPath: string,
  configSource: 'flag' | 'global',
) =>
  Effect.gen(function* () {
    const config = yield* readConfig(configPath);
    const invocation = yield* captureInvocation(process.cwd()).pipe(
      Effect.mapError(
        (error) =>
          new UsageError({
            message: `cannot inspect the current directory: ${error.message}`,
            hint: 'run from an existing directory',
          }),
      ),
    );
    const matcherPaths = yield* resolveMatcherPaths(config);
    const selected = yield* selectProject({
      config,
      configPath,
      invocation,
      matcherPaths,
      projectFlag: flags.project,
    });
    return {
      configPath,
      configSource,
      projectName: selected.name,
      matchedBy: selected.matchedBy,
      project: selected.project,
    } satisfies ResolvedProject;
  });

/** `--config` wins, then the repo's `traces.json`, then the global file; `--project` names live in the global file, so it skips the repo one. */
export const resolveProject = (flags: GlobalFlags) =>
  Effect.gen(function* () {
    if (Option.isSome(flags.config)) {
      return yield* resolveFromFile(flags, flags.config.value, 'flag');
    }
    if (Option.isNone(flags.project)) {
      const repo = yield* findRepoConfig(process.cwd());
      if (Option.isSome(repo)) {
        return {
          configPath: repo.value.path,
          configSource: 'repo',
          projectName: repo.value.name,
          matchedBy: 'repo',
          project: repo.value.project,
        } satisfies ResolvedProject;
      }
    }
    return yield* resolveFromFile(
      flags,
      yield* resolveDefaultConfigPath,
      'global',
    );
  });

/** A config key is user text: `constructor` must not find `Object.prototype.constructor`. */
const serviceConfigOf = (resolved: ResolvedProject, name: string) =>
  Object.hasOwn(resolved.project.services, name)
    ? resolved.project.services[name]
    : undefined;

export const selectService = (
  resolved: ResolvedProject,
  requested: Option.Option<string>,
) => {
  const names = Object.keys(resolved.project.services);
  const available = `available services in "${resolved.projectName}": ${names.join(', ')}`;
  if (Option.isSome(requested)) {
    const config = serviceConfigOf(resolved, requested.value);
    return config === undefined
      ? Effect.fail(
          new UsageError({
            message: `no service named "${requested.value}" in project "${resolved.projectName}"`,
            hint: available,
          }),
        )
      : Effect.succeed({ name: requested.value, config });
  }
  const only = names[0];
  const config =
    only === undefined ? undefined : serviceConfigOf(resolved, only);
  if (names.length === 1 && only !== undefined && config !== undefined) {
    return Effect.succeed({ name: only, config });
  }
  return Effect.fail(
    new UsageError({
      message: `project "${resolved.projectName}" has ${names.length} services; pick one`,
      hint: available,
    }),
  );
};

const DATABASE_EXAMPLE =
  '"databases": {"main": {"engine": "postgres", "provider": "railway", "project": "<railway-project-id>", "service": "<database-service>"}}';

export const selectDatabase = (
  resolved: ResolvedProject,
  requested: Option.Option<string>,
) => {
  const databases = resolved.project.databases ?? {};
  const names = Object.keys(databases);
  if (names.length === 0) {
    return Effect.fail(
      new UsageError({
        message: `project "${resolved.projectName}" has no databases configured`,
        hint: `add to ${resolved.configSource === 'repo' ? 'the top level of' : 'the project in'} ${resolved.configPath}: ${DATABASE_EXAMPLE}; see \`traces skills get core --file references/config.md\``,
      }),
    );
  }
  const available = `available databases in "${resolved.projectName}": ${names.join(', ')}`;
  const name = Option.getOrElse(requested, () =>
    names.length === 1 ? names[0] : undefined,
  );
  if (name === undefined) {
    return Effect.fail(
      new UsageError({
        message: `project "${resolved.projectName}" has ${names.length} databases; pick one`,
        hint: available,
      }),
    );
  }
  const config = Object.hasOwn(databases, name) ? databases[name] : undefined;
  return config === undefined
    ? Effect.fail(
        new UsageError({
          message: `no database named "${name}" in project "${resolved.projectName}"`,
          hint: available,
        }),
      )
    : Effect.succeed({ name, config });
};

const railwayServices = (resolved: ResolvedProject) =>
  Object.values(resolved.project.services).filter(
    (config): config is RailwayServiceConfig =>
      'provider' in config && config.provider === 'railway',
  );

/** With `--env` the flag picks the environment later, so targets differing only in environment are one. */
const distinctRailwayTargets = (
  configs: RailwayServiceConfig[],
  envFlag: Option.Option<string>,
) => {
  const seen = new Set<string>();
  return configs.filter((config) => {
    const key = Option.isSome(envFlag)
      ? config.project
      : `${config.project}\u0000${railwayEnvironmentOf(config)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * One listing per project (names and ids, since a reference may be either), however many services or environments of it the config has. Any project's failure fails the lookup: a name isn't called absent when a project that might hold it couldn't be read.
 * Every project is tried and an auth failure wins over the others, so the exit code does not depend on which request finished first: a login fixes it, and a retry would not.
 */
const railwayServiceListings = (
  railwayClient: RailwayClientEffect,
  projects: string[],
) =>
  Effect.gen(function* () {
    const client = yield* railwayClient;
    const results = yield* Effect.forEach(
      projects,
      (project) =>
        railwayProjectLayout(client, project).pipe(
          Effect.map((layout) => ({
            project,
            services: layout.services,
          })),
          Effect.mapError(
            (cause) => new RailwayProjectLookupFailed({ project, cause }),
          ),
          Effect.result,
        ),
      { concurrency: 'unbounded' },
    );
    const listings: Array<{
      readonly project: string;
      readonly services: ReadonlyArray<{ id: string; name: string }>;
    }> = [];
    const failures: Array<RailwayProjectLookupFailed> = [];
    for (const result of results) {
      if (result._tag === 'Success') listings.push(result.success);
      else failures.push(result.failure);
    }
    const failure =
      failures.find((entry) => entry.cause instanceof ProviderAuthError) ??
      failures[0];
    if (failure !== undefined) return yield* failure;
    return listings;
  });

const describeTarget = (config: RailwayServiceConfig) =>
  `${config.project} (${railwayEnvironmentOf(config)})`;

/**
 * `logs`, `deploys` and `errors <service>` accept a Railway service the config doesn't list. A
 * name that isn't a config key is looked up live in every Railway project the config's Railway
 * services use, by service id or name; it resolves only when exactly one project has it, and the
 * stderr note is printed only then. No match exits 2 with the live services as the hint. When
 * the config uses one project in several environments, `--env` picks the environment; without
 * it a match is ambiguous, since the environment is the only thing left to choose.
 */
export const selectLogService = (
  resolved: ResolvedProject,
  requested: Option.Option<string>,
  envFlag: Option.Option<string>,
  railwayClient: RailwayClientEffect,
) =>
  Effect.gen(function* () {
    if (Option.isNone(requested))
      return yield* selectService(resolved, requested);
    const name = requested.value;
    const configured = serviceConfigOf(resolved, name);
    if (configured !== undefined) return { name, config: configured };

    const targets = distinctRailwayTargets(railwayServices(resolved), envFlag);
    const available = `available services in "${resolved.projectName}": ${Object.keys(resolved.project.services).join(', ')}`;
    const notFound = (hint: string) =>
      new UsageError({
        message: `no service named "${name}" in project "${resolved.projectName}"`,
        hint,
      });
    if (targets.length === 0) return yield* notFound(available);

    const projects = [...new Set(targets.map((entry) => entry.project))];
    const live = yield* railwayServiceListings(railwayClient, projects);
    const liveHint = `${available}; ${live
      .map(
        (entry) =>
          `Railway project ${entry.project} has: ${entry.services.map((service) => service.name).join(', ')}`,
      )
      .join('; ')}`;
    const matches = targets.filter((entry) =>
      live.some(
        (listing) =>
          listing.project === entry.project &&
          listing.services.some(
            (service) => service.id === name || service.name === name,
          ),
      ),
    );
    const target = matches[0];
    if (target === undefined) return yield* notFound(liveHint);
    if (matches.length > 1) {
      const sameProject = matches.every(
        (entry) => entry.project === target.project,
      );
      return yield* new UsageError({
        message: `"${name}" is ambiguous: ${matches.map(describeTarget).join(', ')} all have a Railway service with that id or name`,
        hint: sameProject
          ? `${liveHint}; pass --env <name> to pick the environment (${matches.map(railwayEnvironmentOf).join(', ')})`
          : `${liveHint}; add the one you mean to the config under a name of its own`,
      });
    }

    yield* Console.error(
      `${name} is not in the config; using Railway service "${name}" in project ${target.project}. Add it (or run traces init).`,
    );
    const config: RailwayServiceConfig = {
      provider: 'railway',
      project: target.project,
      service: name,
      ...(target.environment === undefined
        ? {}
        : { environment: target.environment }),
    };
    return { name, config };
  });

export const requireLogProvider = (
  name: string,
  config: ServiceConfig,
): Effect.Effect<LogServiceConfig, UsageError> =>
  hasLogProvider(config)
    ? Effect.succeed(config)
    : new UsageError({
        message: `${name} has no log provider; it's trace-only`,
        hint: `add a "provider" to its config entry to read logs and deploys; trace commands use its otelService "${config.otelService}"`,
      });

const VERCEL_TARGETS = ['production', 'preview'];

export const buildTarget = (
  name: string,
  config: LogServiceConfig,
  envFlag: Option.Option<string>,
): Effect.Effect<ServiceTarget, UsageError> => {
  if (config.provider === 'railway') {
    return Effect.succeed({
      provider: 'railway',
      service: name,
      project: config.project,
      serviceName: config.service,
      environment: railwayEnvironmentFor(config, envFlag),
    });
  }
  const environment = Option.isSome(envFlag) ? envFlag.value : 'production';
  if (!VERCEL_TARGETS.includes(environment)) {
    return Effect.fail(
      new UsageError({
        message: `"${environment}" is not a Vercel target for service "${name}"`,
        hint: 'use --env production or --env preview',
      }),
    );
  }
  return Effect.succeed({
    provider: 'vercel',
    service: name,
    project: config.project,
    ...(config.team === undefined ? {} : { team: config.team }),
    environment,
  });
};

export const missingRailwayAuth = (
  resolved: ResolvedProject,
  uses: 'Railway services' | 'Railway databases' = 'Railway services',
) =>
  new ProviderAuthError({
    provider: 'railway',
    hint: `project "${resolved.projectName}" has ${uses} but no railway.auth; either add "railway": { "auth": { "keychain": "${resolved.projectName}.railway" } } to the project config and run traces secret set ${resolved.projectName}.railway (a token; recommended for agents), or add "railway": { "auth": "cli" } to use the logged-in railway CLI`,
  });

/** The one place that picks the transport: a token goes over HTTP, `cli` shells out to `railway`. */
export const resolveRailwayClient = (
  resolved: ResolvedProject,
  uses?: Parameters<typeof missingRailwayAuth>[1],
) =>
  Effect.gen(function* () {
    const auth = resolved.project.railway?.auth;
    if (auth === undefined) return yield* missingRailwayAuth(resolved, uses);
    if (auth === 'cli') return yield* makeRailwayCliClient;
    return yield* makeRailwayHttpClient(
      Redacted.make(yield* resolveSecretRef(auth)),
    );
  });

export type RailwayClientEffect = ReturnType<typeof resolveRailwayClient>;

/** Resolves the client at most once per command, so the log side and every trace source read the Railway secret once between them. */
export const shareRailwayClient = (resolved: ResolvedProject) =>
  Effect.cached(resolveRailwayClient(resolved));

/** `railwayClient` is passed in so one command run reads the secret once, however many Railway services it builds. */
export const buildSource = (
  target: ServiceTarget,
  railwayClient: RailwayClientEffect,
) =>
  target.provider === 'railway'
    ? railwayClient.pipe(
        Effect.flatMap((client) => makeRailwaySource(target, client)),
      )
    : Effect.gen(function* () {
        const token = yield* findVercelToken;
        return yield* makeVercelSource(target, token.token);
      });

export interface ResolvedService {
  readonly resolved: ResolvedProject;
  readonly name: string;
  readonly target: ServiceTarget;
  readonly source: LogSource;
}

export const resolveService = (
  flags: GlobalFlags,
  service: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolveProject(flags);
    const railwayClient = yield* shareRailwayClient(resolved);
    const selected = yield* selectLogService(
      resolved,
      service,
      flags.env,
      railwayClient,
    );
    const config = yield* requireLogProvider(selected.name, selected.config);
    const target = yield* buildTarget(selected.name, config, flags.env);
    const source = yield* buildSource(target, railwayClient);
    return {
      resolved,
      name: selected.name,
      target,
      source,
    } satisfies ResolvedService;
  });

const TRACING_HINT_EXAMPLE =
  '"tracing": {"provider":"jaeger","url":"https://jaeger.example.com","headers":{"X-API-Key":{"keychain":"<name>"}}}';

export const resolveSecretRef = (
  ref: SecretRef,
): Effect.Effect<
  string,
  | SecretMissing
  | SecretStoreError
  | SecretFileError
  | EnvVarMissing
  | Config.ConfigError,
  Secrets
> => {
  if ('keychain' in ref) {
    return Secrets.use((secrets) => secrets.get(ref.keychain));
  }
  return Config.String(ref.env).pipe(
    Config.option,
    Effect.flatMap((found) =>
      Option.isSome(found) && found.value !== ''
        ? Effect.succeed(found.value)
        : new EnvVarMissing({ name: ref.env }),
    ),
  );
};

const resolveHeaderValue = (value: HeaderValue) =>
  typeof value === 'string' ? Effect.succeed(value) : resolveSecretRef(value);

/** Reads keychain and env values only when called, so log commands never touch either. */
export const resolveHeaders = (
  headers: Readonly<Record<string, HeaderValue>> | undefined,
) =>
  Effect.forEach(
    Object.entries(headers ?? {}),
    ([name, value]) =>
      resolveHeaderValue(value).pipe(
        Effect.map((resolved) => [name, resolved] as const),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((pairs) => Object.fromEntries(pairs)));

export const noTracingConfig = (resolved: ResolvedProject) =>
  new UsageError({
    message: `project "${resolved.projectName}" has no tracing config`,
    hint: `add to ${resolved.configSource === 'repo' ? 'the top level of' : 'the project in'} ${resolved.configPath}: ${TRACING_HINT_EXAMPLE}; see \`traces skills get core --file references/tracing.md\``,
  });

/** A trace source as commands name it: `provider` picks wording and the provider of a trace error group. */
export type TraceSourceRef = {
  readonly name: string;
  readonly provider: TraceSourceConfig['provider'];
};

export const traceSourceConfig = (
  resolved: ResolvedProject,
  sourceName: string,
) =>
  Effect.gen(function* () {
    if (resolved.project.tracing === undefined) {
      return yield* noTracingConfig(resolved);
    }
    const declared = traceSources(resolved.project.tracing);
    const source = declared[sourceName];
    if (source === undefined) {
      return yield* new UsageError({
        message: `project "${resolved.projectName}" has no trace source "${sourceName}"`,
        hint: `declared sources: ${Object.keys(declared).join(', ')}`,
      });
    }
    return source;
  });

/** The source a service reads traces from; fails when the project has no `tracing`. */
const serviceTraceSource = (resolved: ResolvedProject, config: ServiceConfig) =>
  Effect.gen(function* () {
    const name = traceSourceName(resolved.project.tracing, config);
    if (name === undefined) return yield* noTracingConfig(resolved);
    const source = yield* traceSourceConfig(resolved, name);
    return { name, provider: source.provider } satisfies TraceSourceRef;
  });

/** Builds the backend of one named source, switching on its provider like `buildSource` does for logs. `envFlag` picks a Railway source's environment, as it does for Railway services. */
export const buildTraceBackend = (
  resolved: ResolvedProject,
  sourceName: string,
  envFlag: Option.Option<string>,
  railwayClient: RailwayClientEffect,
) =>
  Effect.gen(function* () {
    const source = yield* traceSourceConfig(resolved, sourceName);
    switch (source.provider) {
      case 'jaeger': {
        const headers = yield* resolveHeaders(source.headers);
        return yield* makeJaegerBackend({ url: source.url, headers });
      }
      case 'railway': {
        const client = yield* railwayClient;
        const environmentId = yield* resolveRailwayEnvironmentId(
          client,
          source.project,
          railwayEnvironmentFor(source, envFlag),
        );
        return makeRailwayTraceBackend(client, environmentId);
      }
    }
  });

type TraceBackendEffect = ReturnType<typeof buildTraceBackend>;

/** Like `resolveService` for trace commands, up to the source: nothing here reads a secret or calls a backend, so a command can validate its input before `buildTraceBackend`. The service needs no log provider, only an otelService. */
export const resolveTraceService = (
  flags: GlobalFlags,
  service: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolveProject(flags);
    const selected = yield* selectService(resolved, service);
    const source = yield* serviceTraceSource(resolved, selected.config);
    return {
      resolved,
      name: selected.name,
      otelService: queriedServiceName(
        selected.name,
        selected.config,
        source.provider,
      ),
      source,
    };
  });

export type ErrorSource = 'logs' | 'traces';

const buildLogService = (
  name: string,
  config: LogServiceConfig,
  env: GlobalFlags['env'],
  railwayClient: RailwayClientEffect,
) =>
  Effect.gen(function* () {
    const target = yield* buildTarget(name, config, env);
    const source = yield* buildSource(target, railwayClient);
    return { target, source };
  });

type LogBuild = ReturnType<typeof buildLogService>;

/**
 * Which services `errors` reads, per side. Without `--source` both sides run, the
 * trace side only when the project has `tracing`. A trace-only service takes part in the
 * trace side; naming one when no trace side will run fails like `resolveService`. Each log
 * entry's `build` is deferred so one service's missing token or bad target fails alone
 * instead of aborting the others; each trace service carries its source's backend, an
 * effect cached per source because it reads the keychain. Trace services dedupe by source
 * and otelService: the same name in two sources is two services.
 */
export const resolveErrorScope = (
  flags: GlobalFlags,
  requested: Option.Option<string>,
  sourceFlag: Option.Option<ErrorSource>,
) =>
  Effect.gen(function* () {
    const resolved = yield* resolveProject(flags);
    const wantLogs = Option.isNone(sourceFlag) || sourceFlag.value === 'logs';
    const wantTraces =
      Option.isNone(sourceFlag) || sourceFlag.value === 'traces';
    if (
      Option.isSome(sourceFlag) &&
      sourceFlag.value === 'traces' &&
      resolved.project.tracing === undefined
    ) {
      return yield* noTracingConfig(resolved);
    }
    const traceSide = wantTraces && resolved.project.tracing !== undefined;

    // Built once per run: the fallback lookup and every service's source share it, so the keychain is read once.
    const railwayClient = yield* shareRailwayClient(resolved);
    const candidates: Array<{ name: string; config: ServiceConfig }> =
      Option.isSome(requested)
        ? [
            yield* selectLogService(
              resolved,
              requested,
              flags.env,
              railwayClient,
            ),
          ]
        : Object.entries(resolved.project.services).map(([name, config]) => ({
            name,
            config,
          }));
    if (Option.isSome(requested) && !traceSide) {
      const only = candidates[0];
      if (only !== undefined) yield* requireLogProvider(only.name, only.config);
    }

    const traceServices: Array<{
      name: string;
      otelService: string;
      source: TraceSourceRef;
      build: LogBuild | undefined;
      backend: TraceBackendEffect;
    }> = [];
    // Built lazily and once per source: building reads the keychain, and services of one source share the backend.
    const backends = new Map<string, TraceBackendEffect>();
    const backendOf = (sourceName: string) =>
      Effect.gen(function* () {
        const known = backends.get(sourceName);
        if (known !== undefined) return known;
        const cached = yield* Effect.cached(
          buildTraceBackend(resolved, sourceName, flags.env, railwayClient),
        );
        backends.set(sourceName, cached);
        return cached;
      });
    const logCandidates = candidates.flatMap((candidate) =>
      hasLogProvider(candidate.config)
        ? [{ name: candidate.name, config: candidate.config }]
        : [],
    );
    // Built once per service: the trace side reuses the log side's source to find the deploy `--since deploy` anchors on.
    const builds = new Map<string, LogBuild>();
    for (const selected of logCandidates) {
      builds.set(
        selected.name,
        yield* Effect.cached(
          buildLogService(
            selected.name,
            selected.config,
            flags.env,
            railwayClient,
          ),
        ),
      );
    }
    if (traceSide) {
      for (const candidate of candidates) {
        const source = yield* serviceTraceSource(resolved, candidate.config);
        const otelService = queriedServiceName(
          candidate.name,
          candidate.config,
          source.provider,
        );
        if (
          traceServices.some(
            (known) =>
              known.source.name === source.name &&
              known.otelService === otelService,
          )
        ) {
          continue;
        }
        traceServices.push({
          name: candidate.name,
          otelService,
          source,
          build: builds.get(candidate.name),
          backend: yield* backendOf(source.name),
        });
      }
    }
    const logEntries = wantLogs
      ? logCandidates.flatMap((selected) => {
          const build = builds.get(selected.name);
          return build === undefined ? [] : [{ name: selected.name, build }];
        })
      : [];
    if (logEntries.length === 0 && traceServices.length === 0) {
      return yield* new UsageError({
        message: `project "${resolved.projectName}" has no log services; all are trace-only`,
        hint: 'add a "provider" to a service entry in the config to read its logs, or a "tracing" block to read its traces',
      });
    }

    return {
      resolved,
      entries: logEntries,
      traces:
        traceServices.length === 0 ? undefined : { services: traceServices },
    };
  });
