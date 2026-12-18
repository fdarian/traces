import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE_NANO = 1_791_800_000_000_000_000n;
const INDEXES = [1, 2, 3];

interface FakeJaeger {
  readonly tag: string;
  readonly url: string;
  /** otelService of every summary search that reached this server. */
  readonly searched: Array<string>;
  readonly close: () => void;
}

const startAt = (index: number) => BASE_NANO + BigInt(index) * 1_000_000_000n;

/** Distinct per server, so a trace read from the wrong one shows in the output. */
const traceIdOf = (tag: string, owner: number, index: number) =>
  `${tag}${owner}${index}`.repeat(8);

const summaryOf = (
  tag: string,
  owner: number,
  otelService: string,
  index: number,
) => ({
  traceId: traceIdOf(tag, owner, index),
  rootServiceName: otelService,
  rootOperationName: 'GET /x',
  spanCount: 1,
  errorSpanCount: 1,
  services: [{ name: otelService, spanCount: 1 }],
  minStartTimeUnixNano: startAt(index).toString(),
  maxEndTimeUnixNano: (startAt(index) + 100_000_000n).toString(),
});

const traceOf = (
  tag: string,
  owner: number,
  otelService: string,
  index: number,
) => ({
  result: {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: otelService } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: traceIdOf(tag, owner, index),
                spanId: `${tag}${owner}${index}`.padEnd(16, '0'),
                name: 'GET /x',
                kind: 'SPAN_KIND_SERVER',
                startTimeUnixNano: startAt(index).toString(),
                endTimeUnixNano: (startAt(index) + 100_000_000n).toString(),
                status: { code: 'STATUS_CODE_ERROR' },
                events: [
                  {
                    name: 'exception',
                    timeUnixNano: startAt(index).toString(),
                    attributes: [
                      {
                        key: 'exception.type',
                        value: { stringValue: 'TypeError' },
                      },
                      {
                        key: 'exception.message',
                        value: { stringValue: `${tag} broke` },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
});

/** A Jaeger v2 that holds error traces only for the given otel services. */
const startFakeJaeger = async (
  tag: string,
  owned: ReadonlyArray<string>,
): Promise<FakeJaeger & { readonly server: Server }> => {
  const searched: Array<string> = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fake');
    if (url.pathname === '/api/v3/trace-summaries') {
      const service = url.searchParams.get('query.service_name') ?? '';
      searched.push(service);
      const max =
        BigInt(Date.parse(url.searchParams.get('query.start_time_max') ?? '')) *
        1_000_000n;
      const summaries = owned.includes(service)
        ? INDEXES.map((index) =>
            summaryOf(tag, owned.indexOf(service), service, index),
          ).filter((summary) => BigInt(summary.minStartTimeUnixNano) <= max)
        : [];
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ summaries }));
      return;
    }
    const match = /\/api\/v3\/traces\/(\w+)$/.exec(url.pathname);
    for (const [owner, service] of owned.entries()) {
      const index = INDEXES.find(
        (candidate) => traceIdOf(tag, owner, candidate) === match?.[1],
      );
      if (index !== undefined) {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(traceOf(tag, owner, service, index)));
        return;
      }
    }
    response.writeHead(404).end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return {
    tag,
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    searched,
    server,
    close: () => server.close(),
  };
};

let first: Awaited<ReturnType<typeof startFakeJaeger>>;
let second: Awaited<ReturnType<typeof startFakeJaeger>>;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'traces-sources-'));
  first = await startFakeJaeger('aa', ['web-otel', 'shared']);
  second = await startFakeJaeger('bb', ['api-otel', 'shared']);
});

afterAll(() => {
  first.close();
  second.close();
});

const configFor = (services: Record<string, unknown>) => {
  const path = join(dir, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      projects: {
        app: {
          matcher: { type: 'git', repo: 'acme/app' },
          tracing: {
            main: { provider: 'jaeger', url: first.url },
            eu: { provider: 'jaeger', url: second.url },
          },
          services,
        },
      },
    }),
  );
  return path;
};

const spawnCli = async (command: string, args: ReadonlyArray<string>) => {
  first.searched.length = 0;
  second.searched.length = 0;
  const child = Bun.spawn(
    [
      'bun',
      'src/main.ts',
      command,
      ...args,
      '--project',
      'app',
      '--since',
      '2026-10-01T00:00:00Z',
      '--until',
      '2026-10-30T00:00:00Z',
      '--json',
    ],
    { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const rows = stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { rows, stderr, code };
};

const SERVICES = {
  web: { otelService: 'web-otel', tracing: 'main' },
  api: { otelService: 'api-otel', tracing: 'eu' },
};

describe('spans and errors route by trace source', () => {
  test('spans reads only the source the service is bound to', async () => {
    const config = configFor(SERVICES);
    const web = await spawnCli('spans', ['web', '--config', config]);
    expect(web.code).toBe(0);
    expect(web.rows.map((row) => row.traceId)).toEqual(
      INDEXES.map((index) => traceIdOf('aa', 0, index)),
    );
    expect(first.searched).toEqual(['web-otel']);
    expect(second.searched).toEqual([]);

    const api = await spawnCli('spans', ['api', '--config', config]);
    expect(api.code).toBe(0);
    expect(api.rows.map((row) => row.traceId)).toEqual(
      INDEXES.map((index) => traceIdOf('bb', 0, index)),
    );
    expect(first.searched).toEqual([]);
    expect(second.searched).toEqual(['api-otel']);
  });

  test('errors without a service scans each service in its own source', async () => {
    const result = await spawnCli('errors', ['--config', configFor(SERVICES)]);
    expect(result.code).toBe(0);
    const bySummary = result.rows
      .map((row) => `${row.service}:${row.provider}:${row.sample}`)
      .sort();
    expect(bySummary).toEqual([
      'api:jaeger:TypeError: bb broke',
      'web:jaeger:TypeError: aa broke',
    ]);
    const hints = Object.fromEntries(
      result.rows.map((row) => [row.service, row.traceId]),
    );
    expect(hints).toEqual({
      web: traceIdOf('aa', 0, 3),
      api: traceIdOf('bb', 0, 3),
    });
    expect(new Set(first.searched)).toEqual(new Set(['web-otel']));
    expect(new Set(second.searched)).toEqual(new Set(['api-otel']));
  });

  test('one otelService name in two sources is two services; in one source it is scanned once', async () => {
    const result = await spawnCli('errors', [
      '--config',
      configFor({
        a: { otelService: 'shared', tracing: 'main' },
        b: { otelService: 'shared', tracing: 'eu' },
        c: { otelService: 'shared', tracing: 'main' },
      }),
    ]);
    expect(result.code).toBe(0);
    expect(result.rows.map((row) => row.service).sort()).toEqual(['a', 'b']);
    expect(first.searched.every((service) => service === 'shared')).toBe(true);
    expect(second.searched.every((service) => service === 'shared')).toBe(true);
    expect(first.searched.length).toBeGreaterThan(0);
    expect(second.searched.length).toBeGreaterThan(0);
  });
});

const STITCH_TRACE_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00';

const stitchSpan = (
  spanId: string,
  parentSpanId: string | undefined,
  offsetMs: number,
  serviceName: string,
) => ({
  resource: {
    attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
  },
  scopeSpans: [
    {
      spans: [
        {
          traceId: STITCH_TRACE_ID,
          spanId,
          ...(parentSpanId === undefined ? {} : { parentSpanId }),
          name: `op-${spanId}`,
          kind: 'SPAN_KIND_SERVER',
          startTimeUnixNano: (
            BASE_NANO +
            BigInt(offsetMs) * 1_000_000n
          ).toString(),
          endTimeUnixNano: (
            BASE_NANO +
            BigInt(offsetMs + 10) * 1_000_000n
          ).toString(),
        },
      ],
    },
  ],
});

/** Serves `resourceSpans` for the stitch trace; with `undefined`, a 404 like a Jaeger that never saw it. */
const startTraceHolder = async (
  resourceSpans: ReadonlyArray<unknown> | undefined,
) => {
  const requested: Array<string> = [];
  const server = createServer((request, response) => {
    requested.push(request.url ?? '');
    if (resourceSpans === undefined) {
      response.writeHead(404).end('not found');
      return;
    }
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ result: { resourceSpans } }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    requested,
    close: () => server.close(),
  };
};

/** A URL nothing listens on, so a request fails with a refused connection. */
const deadUrl = async () => {
  const holder = await startTraceHolder(undefined);
  holder.close();
  return holder.url;
};

// The trace is root(web) -> x2(api) -> c1(web) -> x3(api); each source holds only its own spans.
const WEB_HALF = [
  stitchSpan('root', undefined, 0, 'web'),
  stitchSpan('c1', 'x2', 20, 'web'),
];
const API_HALF = [
  stitchSpan('x2', 'root', 10, 'api'),
  stitchSpan('x3', 'c1', 30, 'api'),
];

const stitchConfig = (tracing: Record<string, unknown>) => {
  const path = join(dir, `stitch-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      projects: {
        app: {
          matcher: { type: 'git', repo: 'acme/app' },
          tracing,
          services: {
            web: { otelService: 'web', tracing: Object.keys(tracing)[0] },
          },
        },
      },
    }),
  );
  return path;
};

const runTrace = async (config: string, flags: ReadonlyArray<string> = []) => {
  const child = Bun.spawn(
    [
      'bun',
      'src/main.ts',
      'trace',
      STITCH_TRACE_ID,
      '--project',
      'app',
      '--config',
      config,
      '--json',
      ...flags,
    ],
    { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const rows = stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { rows, stderr, code };
};

const tree = (rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.map((row) => `${row.spanId}@${row.depth}:${row.service}`);

describe('trace stitches every trace source', () => {
  test('two sources each holding half of one trace print one tree with cross-source parents', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const eu = await startTraceHolder(API_HALF);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        eu: { provider: 'jaeger', url: eu.url },
      }),
    );
    main.close();
    eu.close();
    expect(result.code).toBe(0);
    expect(tree(result.rows)).toEqual([
      'root@0:web',
      'x2@1:api',
      'c1@2:web',
      'x3@3:api',
    ]);
    expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
      'main: 2 spans',
      'eu: 2 spans',
    ]);
  });

  test('--source narrows the read; the half left out shows as orphans and the other source is not asked', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const eu = await startTraceHolder(API_HALF);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        eu: { provider: 'jaeger', url: eu.url },
      }),
      ['--source', 'eu'],
    );
    main.close();
    eu.close();
    expect(result.code).toBe(0);
    expect(tree(result.rows)).toEqual(['x2@0:api', 'x3@0:api']);
    expect(main.requested).toEqual([]);
    expect(result.stderr).toContain('eu: 2 spans');
    expect(result.stderr).not.toContain('main:');
  });

  test('--source is repeatable and an unknown name exits 2 naming the declared sources', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const eu = await startTraceHolder(API_HALF);
    const config = stitchConfig({
      main: { provider: 'jaeger', url: main.url },
      eu: { provider: 'jaeger', url: eu.url },
    });
    const both = await runTrace(config, ['--source', 'eu', '--source', 'main']);
    expect(tree(both.rows)).toHaveLength(4);
    const unknown = await runTrace(config, ['--source', 'nope']);
    main.close();
    eu.close();
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('no trace source "nope"');
    expect(unknown.stderr).toContain('main, eu');
  });

  test('a source that is down still lets the other half print, with the failure on stderr and exit 0', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        eu: { provider: 'jaeger', url: await deadUrl() },
      }),
    );
    main.close();
    expect(result.code).toBe(0);
    expect(tree(result.rows)).toEqual(['root@0:web', 'c1@0:web']);
    expect(result.rows[1]?.parentSpanId).toBe('x2');
    expect(result.stderr).toContain('main: 2 spans');
    expect(result.stderr).toContain('eu: unreachable');
    expect(result.stderr).toContain('error: eu:');
  });

  test('a source that never saw the trace is reported as not found', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const staging = await startTraceHolder(undefined);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        staging: { provider: 'jaeger', url: staging.url },
      }),
    );
    main.close();
    staging.close();
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('staging: not found');
    expect(result.stderr).not.toContain('error:');
  });

  test('every source missing exits 1 and still says what each source answered', async () => {
    const a = await startTraceHolder(undefined);
    const b = await startTraceHolder(undefined);
    const result = await runTrace(
      stitchConfig({
        a: { provider: 'jaeger', url: a.url },
        b: { provider: 'jaeger', url: b.url },
      }),
    );
    a.close();
    b.close();
    expect(result.code).toBe(1);
    expect(result.rows).toEqual([]);
    expect(result.stderr).toContain('a: not found\nb: not found\n');
    expect(result.stderr).toContain('error: trace');
  });

  test('no spans and a source down exits with that failure, printed once after the per-source lines', async () => {
    const a = await startTraceHolder(undefined);
    const result = await runTrace(
      stitchConfig({
        a: { provider: 'jaeger', url: a.url },
        b: { provider: 'jaeger', url: await deadUrl() },
      }),
    );
    a.close();
    expect(result.code).toBe(1);
    expect(result.rows).toEqual([]);
    expect(result.stderr).toContain('a: not found\nb: unreachable\n');
    expect(result.stderr.match(/^error:/gm)).toHaveLength(1);
    expect(result.stderr).not.toContain('error: trace');
  });

  test('--source on a dead source alone prints its line and fails', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        dead: { provider: 'jaeger', url: await deadUrl() },
      }),
      ['--source', 'dead'],
    );
    main.close();
    expect(result.code).toBe(1);
    expect(result.rows).toEqual([]);
    expect(result.stderr).toContain('dead: unreachable');
    expect(result.stderr).not.toContain('main:');
    expect(result.stderr.match(/^error:/gm)).toHaveLength(1);
  });

  test('two failed sources with no spans print the first as the failure and the other with its source name', async () => {
    const result = await runTrace(
      stitchConfig({
        x: { provider: 'jaeger', url: await deadUrl() },
        y: { provider: 'jaeger', url: await deadUrl() },
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('x: unreachable\ny: unreachable\n');
    expect(result.stderr).toContain('error: y:');
    expect(result.stderr.match(/^error:/gm)).toHaveLength(2);
  });

  test('a source whose backend cannot be built is a failed outcome and the others still print', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const result = await runTrace(
      stitchConfig({
        main: { provider: 'jaeger', url: main.url },
        locked: {
          provider: 'jaeger',
          url: 'http://localhost:1',
          headers: { Authorization: { env: 'TRACES_TEST_UNSET_TOKEN' } },
        },
      }),
    );
    main.close();
    expect(result.code).toBe(0);
    expect(tree(result.rows)).toEqual(['root@0:web', 'c1@0:web']);
    expect(result.stderr).toContain('main: 2 spans\nlocked: unavailable\n');
    expect(result.stderr).toContain('error: locked:');
    expect(result.stderr).toContain('TRACES_TEST_UNSET_TOKEN');
  });

  test('a build failure with no spans anywhere fails with that error once', async () => {
    const a = await startTraceHolder(undefined);
    const result = await runTrace(
      stitchConfig({
        a: { provider: 'jaeger', url: a.url },
        locked: {
          provider: 'jaeger',
          url: 'http://localhost:1',
          headers: { Authorization: { env: 'TRACES_TEST_UNSET_TOKEN' } },
        },
      }),
    );
    a.close();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('a: not found\nlocked: unavailable\n');
    expect(result.stderr.match(/^error:/gm)).toHaveLength(1);
    expect(result.stderr).toContain('TRACES_TEST_UNSET_TOKEN');
  });

  test('a project with one source prints no per-source lines', async () => {
    const main = await startTraceHolder(WEB_HALF);
    const result = await runTrace(
      stitchConfig({ main: { provider: 'jaeger', url: main.url } }),
    );
    main.close();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });
});
