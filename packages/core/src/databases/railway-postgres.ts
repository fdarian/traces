import { Effect, Redacted } from 'effect';
import { ProviderNotFound } from '../logs/errors.js';
import type { RailwayClient } from '../logs/railway/client.js';
import {
  describeNamed,
  findByIdOrName,
  type RailwayNamed,
  railwayProjectLayout,
} from '../logs/railway/discovery.js';
import { PROVIDER } from '../logs/railway/normalize.js';
import { ConnectionUrlError, NoReadOnlyUserError } from './errors.js';
import {
  ReadOnlyUrlData,
  SERVICE_INSTANCE_QUERY,
  ServiceInstanceData,
  VARIABLES_QUERY,
} from './queries.js';

const POSTGRES_PORT = 5432;
const POSTGRES_PROTOCOLS = ['postgres:', 'postgresql:'];
// The tunnel ends inside the service's container, so a public proxy address leads nowhere.
const PRIVATE_DOMAIN_SUFFIX = '.railway.internal';

export interface RailwayDatabaseTarget {
  /** Project id. */
  readonly project: string;
  /** Name or id. */
  readonly service: string;
  /** Name or id. */
  readonly environment: string;
}

export interface RailwayPostgres {
  /** Also the SSH username of the tunnel. */
  readonly serviceInstanceId: string;
  readonly remotePort: number;
  /** The read-only user's URL, with the address inside Railway. */
  readonly url: Redacted.Redacted<URL>;
}

const requireNamed = (
  kind: 'service' | 'environment',
  entries: ReadonlyArray<RailwayNamed>,
  reference: string,
  project: string,
) =>
  Effect.gen(function* () {
    const entry = findByIdOrName(entries, reference);
    if (entry === undefined) {
      return yield* new ProviderNotFound({
        provider: PROVIDER,
        what: `${kind} "${reference}" in project ${project}`,
        hint: `available ${kind}s: ${describeNamed(entries)}`,
      });
    }
    return entry;
  });

/** Looks up the database's read-only connection URL; there is no fallback to the read-write one. */
export const resolveRailwayPostgres = (
  client: RailwayClient,
  target: RailwayDatabaseTarget,
) =>
  Effect.gen(function* () {
    const layout = yield* railwayProjectLayout(client, target.project);
    const service = yield* requireNamed(
      'service',
      layout.services,
      target.service,
      target.project,
    );
    const environment = yield* requireNamed(
      'environment',
      layout.environments,
      target.environment,
      target.project,
    );
    const names = { service: service.name, environment: environment.name };

    const instance = (yield* client.query(
      'serviceInstance',
      SERVICE_INSTANCE_QUERY,
      { e: environment.id, s: service.id },
      ServiceInstanceData,
    )).serviceInstance;
    if (instance.latestDeployment === null) {
      return yield* new ProviderNotFound({
        provider: PROVIDER,
        what: `a deployment of service "${service.name}" in environment "${environment.name}"`,
        hint: 'deploy the database first',
      });
    }

    const data = yield* client.query(
      'variables',
      VARIABLES_QUERY,
      { p: target.project, e: environment.id, s: service.id },
      ReadOnlyUrlData,
      { secretResponse: true },
    );
    const value = data.variables.READONLY_DATABASE_URL;
    if (value === undefined || value === null || value === '') {
      return yield* new NoReadOnlyUserError(names);
    }
    // The parse error quotes its input, password included, so it is dropped.
    const url = yield* Effect.try({
      try: () => new URL(value),
      catch: () => new ConnectionUrlError(names),
    });
    const host = url.hostname.toLowerCase();
    // A URL naming another service would send its credentials into this one's container.
    // Checked only when Railway returns the domain, so that its absence can't block every database.
    const ownDomain = data.variables.RAILWAY_PRIVATE_DOMAIN?.toLowerCase();
    if (
      !POSTGRES_PROTOCOLS.includes(url.protocol) ||
      !host.endsWith(PRIVATE_DOMAIN_SUFFIX) ||
      (ownDomain !== undefined && host !== ownDomain)
    ) {
      return yield* new ConnectionUrlError(names);
    }

    const postgres: RailwayPostgres = {
      serviceInstanceId: instance.id,
      remotePort: url.port === '' ? POSTGRES_PORT : Number(url.port),
      url: Redacted.make(url),
    };
    return postgres;
  });

/** The same URL, pointed at the local end of the tunnel. */
export const localConnectionUrl = (
  url: Redacted.Redacted<URL>,
  localPort: number,
): Redacted.Redacted<URL> => {
  const local = new URL(Redacted.value(url));
  local.hostname = '127.0.0.1';
  local.port = String(localPort);
  return Redacted.make(local);
};
