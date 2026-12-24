import { describe, expect, test } from 'bun:test';
import { Cause, Effect, Redacted } from 'effect';
import {
  localConnectionUrl,
  makeRailwayCliClient,
  makeRailwayHttpClient,
  type RailwayClient,
  type RailwayDatabaseTarget,
  resolveRailwayPostgres,
} from '#/index.js';
import {
  type FakeRailwayCliOptions,
  fakeRailwayCli,
  fakeRailwayHttp,
  fixture,
  type RailwayCall,
} from './logs-helpers.ts';

const target: RailwayDatabaseTarget = {
  project: 'proj-1',
  service: 'api',
  environment: 'production',
};

const PASSWORD = 's3cret-pw';
const OTHER_SECRET = 'other-variable-value';
const URL_VALUE = `postgresql://reader:${PASSWORD}@db.railway.internal:6000/app?sslmode=require`;

interface Reply {
  readonly variables?: unknown;
  readonly deployed?: boolean;
}

const respond =
  (reply: Reply) =>
  (call: RailwayCall): unknown => {
    if (call.document.includes('project(id'))
      return fixture('railway-project.json');
    if (call.document.includes('serviceInstance(')) {
      return {
        serviceInstance: {
          id: 'instance-1',
          latestDeployment:
            reply.deployed === false ? null : { id: 'deployment-1' },
        },
      };
    }
    return { variables: reply.variables };
  };

const overHttp = <A, E>(
  reply: Reply,
  run: (client: RailwayClient) => Effect.Effect<A, E>,
  calls: Array<RailwayCall> = [],
) =>
  makeRailwayHttpClient(Redacted.make('token')).pipe(
    Effect.flatMap(run),
    Effect.provide(fakeRailwayHttp(respond(reply), calls as never)),
    Effect.runPromise,
  );

const overCli = <A, E>(
  options: FakeRailwayCliOptions,
  run: (client: RailwayClient) => Effect.Effect<A, E>,
) =>
  makeRailwayCliClient.pipe(
    Effect.flatMap(run),
    Effect.provide(
      fakeRailwayCli(
        respond({ variables: { READONLY_DATABASE_URL: URL_VALUE } }),
        [],
        options,
      ),
    ),
    Effect.runPromise,
  );

const failure = (reply: Reply, override: Partial<RailwayDatabaseTarget> = {}) =>
  overHttp(reply, (client) =>
    Effect.flip(resolveRailwayPostgres(client, { ...target, ...override })),
  );

/** Everything a CLI could print about an error, the TRACES_DEBUG stack included. */
const printed = (error: unknown) =>
  [
    JSON.stringify(error),
    String(error),
    Cause.pretty(Cause.fail(error)),
    String((error as { cause?: unknown }).cause),
  ].join('\n');

describe('resolveRailwayPostgres', () => {
  test('reads the read-only URL of the service instance', async () => {
    const calls: Array<RailwayCall> = [];
    const database = await overHttp(
      {
        variables: {
          DATABASE_URL: 'postgresql://admin:pw@db.internal/app',
          READONLY_DATABASE_URL: URL_VALUE,
        },
      },
      (client) => resolveRailwayPostgres(client, target),
      calls,
    );
    expect(database.serviceInstanceId).toBe('instance-1');
    expect(database.remotePort).toBe(6000);
    expect(Redacted.value(database.url).href).toBe(URL_VALUE);
    expect(JSON.stringify(database)).not.toContain(PASSWORD);
    expect(calls.map((call) => call.variables)).toEqual([
      { id: 'proj-1' },
      { e: 'env-prod', s: 'svc-api' },
      { p: 'proj-1', e: 'env-prod', s: 'svc-api' },
    ]);
  });

  test('accepts ids and defaults to the Postgres port', async () => {
    const database = await overHttp(
      {
        variables: {
          READONLY_DATABASE_URL: 'postgres://reader@db.railway.internal/app',
        },
      },
      (client) =>
        resolveRailwayPostgres(client, {
          project: 'proj-1',
          service: 'svc-api',
          environment: 'env-prod',
        }),
    );
    expect(database.remotePort).toBe(5432);
  });

  for (const [name, value] of [
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
  ] as const) {
    test(`never falls back to the read-write URL when the read-only one is ${name}`, async () => {
      const error = await failure({
        variables: {
          DATABASE_URL: URL_VALUE,
          ...(value === undefined ? {} : { READONLY_DATABASE_URL: value }),
        },
      });
      expect(error).toMatchObject({
        _tag: 'NoReadOnlyUserError',
        service: 'api',
        environment: 'production',
      });
      expect(printed(error)).not.toContain(PASSWORD);
    });
  }

  for (const value of [
    PASSWORD,
    `mysql://reader:${PASSWORD}@db.internal/app`,
    `postgresql:${PASSWORD}`,
    `postgresql://reader:${PASSWORD}@proxy.rlwy.net:41234/app`,
  ]) {
    test(`rejects ${value.slice(0, 11)}... without quoting it`, async () => {
      const error = await failure({
        variables: { READONLY_DATABASE_URL: value },
      });
      expect(error._tag).toBe('ConnectionUrlError');
      expect(printed(error)).not.toContain(PASSWORD);
    });
  }

  test("requires the URL to be on the service's own private domain", async () => {
    const variables = {
      READONLY_DATABASE_URL: URL_VALUE,
      RAILWAY_PRIVATE_DOMAIN: 'api.railway.internal',
    };
    const error = await failure({ variables });
    expect(error._tag).toBe('ConnectionUrlError');
    const database = await overHttp(
      {
        variables: {
          ...variables,
          RAILWAY_PRIVATE_DOMAIN: 'DB.railway.internal',
        },
      },
      (client) => resolveRailwayPostgres(client, target),
    );
    expect(database.remotePort).toBe(6000);
  });

  test('a variables response of the wrong shape quotes no value', async () => {
    const error = await failure({
      variables: { READONLY_DATABASE_URL: [URL_VALUE, OTHER_SECRET] },
    });
    expect(error._tag).toBe('ProviderResponseInvalid');
    expect(printed(error)).not.toContain(PASSWORD);
    expect(printed(error)).not.toContain(OTHER_SECRET);
  });

  test('an unknown service or environment lists what exists', async () => {
    expect(await failure({}, { service: 'nope' })).toMatchObject({
      _tag: 'ProviderNotFound',
      hint: expect.stringContaining('api (svc-api)'),
    });
    expect(await failure({}, { environment: 'nope' })).toMatchObject({
      _tag: 'ProviderNotFound',
      hint: expect.stringContaining('production (env-prod)'),
    });
  });

  test('needs a deployed instance', async () => {
    expect(await failure({ deployed: false })).toMatchObject({
      _tag: 'ProviderNotFound',
      what: expect.stringContaining('a deployment of'),
    });
  });

  test('a failed variables query over HTTP quotes no response message', async () => {
    const error = await makeRailwayHttpClient(Redacted.make('token')).pipe(
      Effect.flatMap((client) =>
        Effect.flip(
          client.query('variables', 'query', {}, undefined as never, {
            secretResponse: true,
          }),
        ),
      ),
      Effect.provide(
        fakeRailwayHttp(() => null, [], {
          body: { errors: [{ message: `cannot render ${URL_VALUE}` }] },
        }),
      ),
      Effect.runPromise,
    );
    expect(printed(error)).not.toContain(PASSWORD);
  });

  // The CLI prints the same stdout for every call, so the query is checked directly.
  for (const [name, options] of [
    ['a failed run', { exitCode: 1, stdout: URL_VALUE }],
    ['output that is not JSON', { stdout: URL_VALUE }],
    ['stderr', { exitCode: 1, stdout: '', stderr: URL_VALUE }],
    [
      'a GraphQL message',
      { stdout: JSON.stringify({ errors: [{ message: URL_VALUE }] }) },
    ],
  ] as const) {
    test(`a secret query over the CLI quotes nothing from ${name}`, async () => {
      const error = await overCli(options, (client) =>
        Effect.flip(
          client.query('variables', 'query', {}, undefined as never, {
            secretResponse: true,
          }),
        ),
      );
      expect(printed(error)).not.toContain(PASSWORD);
    });
  }
});

describe('localConnectionUrl', () => {
  test('points at the tunnel and keeps everything else', () => {
    const local = localConnectionUrl(
      Redacted.make(
        new URL('postgresql://reader:p%40ss@db.internal/app?sslmode=require'),
      ),
      6543,
    );
    expect(Redacted.value(local).href).toBe(
      'postgresql://reader:p%40ss@127.0.0.1:6543/app?sslmode=require',
    );
    expect(String(local)).not.toContain('p%40ss');
  });
});
