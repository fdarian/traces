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
