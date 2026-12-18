import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HELPERS = join(
  import.meta.dir,
  '../../../packages/core/test/traces-railway-helpers.ts',
);

/** `railway api <document> --compact --raw-var k=v ...`, answered from a trace store with the core adapter's own fake RailQL. */
const FAKE_RAILWAY = `#!/usr/bin/env bun
import { readFileSync, appendFileSync } from 'node:fs';
import { railqlFromStore, seriesReply } from '${HELPERS}';
const args = process.argv.slice(2);
const document = args[1];
const variables = {};
for (let index = 2; index < args.length; index += 1) {
  if (args[index] !== '--raw-var' && args[index] !== '--var') continue;
  const pair = args[index + 1];
  const split = pair.indexOf('=');
  const value = pair.slice(split + 1);
  variables[pair.slice(0, split)] = args[index] === '--var' ? Number(value) : value;
}
const reply = (data) => console.log(JSON.stringify({ data }));
if (document.includes('project(')) {
  reply({ project: {
    services: { edges: [{ node: { id: 'svc-web', name: 'acme-web' } }] },
    environments: { edges: [
      { node: { id: 'env-prod', name: 'production' } },
      { node: { id: 'env-staging', name: 'staging' } },
    ] },
  } });
} else {
  appendFileSync(process.env.FAKE_RAILWAY_LOG, variables.e + ' ' + variables.q + '\\n');
  if (process.env.FAKE_RAILWAY_UNAUTHORIZED === '1') {
    console.log(JSON.stringify({ errors: [{ message: 'Not Authorized' }] }));
    process.exit(0);
  }
  const query = String(variables.q);
  if (query.includes('rollup count by top 49 service')) {
    reply(seriesReply([[{ key: 'service', value: 'svc-web', display: 'acme-web' }]]).data);
  } else {
    const traces = JSON.parse(readFileSync(process.env.FAKE_RAILWAY_STORE, 'utf8'));
    const answer = railqlFromStore({ traces })({ operation: 'railqlQuery', document, variables, query });
    reply(answer.data);
  }
}
`;

const TRACE_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const BASE_NANO = 1_791_800_000_000_000_000n;
const ROOT = 'a1a1a1a1a1a1a1a1';
const API = 'b2b2b2b2b2b2b2b2';
const WORKER = 'c3c3c3c3c3c3c3c3';
const WEB = { id: 'svc-web', name: 'acme-web' };

let dir: string;
let log: string;
let store: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'traces-railway-source-'));
  const bin = join(dir, 'railway');
  writeFileSync(bin, FAKE_RAILWAY);
  chmodSync(bin, 0o755);
  log = join(dir, 'calls.log');
  store = join(dir, 'store.json');
});

const railwayTrace = (traceId: string, startedAt: string) => ({
  traceId,
  rootServiceId: WEB.id,
  rootName: 'GET /orders',
  startedAt,
  duration: 80,
  errorCount: 0,
  spans: [
    {
      spanId: API,
      parentSpanId: ROOT,
      service: WEB,
      name: 'orders.load',
      timestamp: startedAt,
      duration: 30,
    },
    {
      spanId: WORKER,
      parentSpanId: API,
      service: WEB,
      name: 'db.query',
      timestamp: startedAt,
      duration: 10,
    },
  ],
});

const writeStore = (traces: ReadonlyArray<unknown>) => {
  writeFileSync(store, JSON.stringify(traces));
  writeFileSync(log, '');
};

const configWith = (
  tracing: unknown,
  auth: unknown = 'cli',
  services: unknown = { web: { otelService: 'acme-web', tracing: 'rw' } },
) => {
  const path = join(dir, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      projects: {
        app: {
          matcher: { type: 'git', repo: 'acme/app' },
          railway: { auth },
          tracing,
          services,
        },
      },
    }),
  );
  return path;
};

const RAILWAY_SOURCE = {
  provider: 'railway',
  project: 'proj-1',
  environment: 'production',
};

const run = async (
  command: string,
  args: ReadonlyArray<string>,
  config: string,
  env: Record<string, string> = {},
) => {
  const child = Bun.spawn(
    [
      'bun',
      'src/main.ts',
      command,
      ...args,
      '--project',
      'app',
      '--config',
      config,
    ],
    {
      cwd: join(import.meta.dir, '..'),
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_RAILWAY_LOG: log,
        FAKE_RAILWAY_STORE: store,
        ...env,
      },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const rows = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { stdout, rows, stderr, code };
};

const queriesSent = () =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line !== '');

describe('a Railway trace source', () => {
  test('spans reads the service through the source environment', async () => {
    writeStore([railwayTrace('1'.repeat(32), '2026-10-15 12:00:00.000')]);
    const result = await run(
      'spans',
      [
        'web',
        '--since',
        '2026-10-01T00:00:00Z',
        '--until',
        '2026-10-30T00:00:00Z',
        '--json',
      ],
      configWith({ rw: RAILWAY_SOURCE }),
    );
    expect(result.code).toBe(0);
    expect(result.rows.map((row) => row.traceId)).toEqual(['1'.repeat(32)]);
    expect(queriesSent().every((line) => line.startsWith('env-prod '))).toBe(
      true,
    );
    expect(queriesSent()[0]).toContain('service=acme-web');
  });

  test('a Railway service is queried by its Railway service name, not its config key', async () => {
    writeStore([railwayTrace('1'.repeat(32), '2026-10-15 12:00:00.000')]);
    const config = configWith({ rw: RAILWAY_SOURCE }, 'cli', {
      web: {
        provider: 'railway',
        project: 'proj-1',
        service: 'acme-web',
        tracing: 'rw',
      },
    });
    const spans = await run(
      'spans',
      [
        'web',
        '--since',
        '2026-10-01T00:00:00Z',
        '--until',
        '2026-10-30T00:00:00Z',
        '--json',
      ],
      config,
    );
    expect(spans.code).toBe(0);
    expect(spans.rows.map((row) => row.traceId)).toEqual(['1'.repeat(32)]);
    expect(queriesSent()[0]).toContain('service=acme-web');

    const services = await run('services', ['--json'], config);
    const document = JSON.parse(services.stdout) as {
      services: ReadonlyArray<Record<string, unknown>>;
    };
    expect(document.services[0]?.otelService).toBe('acme-web');
    expect(document.services[0]?.otelInSource).toBe(true);
  });

  test('a Railway service configured by id is judged by the name behind that id', async () => {
    writeStore([railwayTrace('1'.repeat(32), '2026-10-15 12:00:00.000')]);
    const config = configWith({ rw: RAILWAY_SOURCE }, 'cli', {
      web: {
        provider: 'railway',
        project: 'proj-1',
        service: WEB.id,
        tracing: 'rw',
      },
      ghost: {
        provider: 'railway',
        project: 'proj-1',
        service: 'svc-gone',
        tracing: 'rw',
      },
    });
    const services = await run('services', ['--json'], config);
    const document = JSON.parse(services.stdout) as {
      services: ReadonlyArray<Record<string, unknown>>;
    };
    expect(document.services[0]).toMatchObject({
      service: 'web',
      otelService: WEB.name,
      otelInSource: true,
    });
    expect(document.services[1]).toMatchObject({
      service: 'ghost',
      otelService: 'svc-gone',
      otelInSource: false,
    });

    const text = await run('services', [], config);
    expect(text.stdout).toContain('✓');
    expect(text.stdout).toContain('– no spans');
  });

  test('--env picks the environment the way it does for a Railway service', async () => {
    writeStore([railwayTrace('1'.repeat(32), '2026-10-15 12:00:00.000')]);
    const result = await run(
      'spans',
      [
        'web',
        '--env',
        'staging',
        '--since',
        '2026-10-01T00:00:00Z',
        '--until',
        '2026-10-30T00:00:00Z',
        '--json',
      ],
      configWith({ rw: RAILWAY_SOURCE }),
    );
    expect(result.code).toBe(0);
    expect(queriesSent().every((line) => line.startsWith('env-staging '))).toBe(
      true,
    );
  });

  test('an unknown environment fails naming the available ones', async () => {
    writeStore([]);
    const result = await run(
      'spans',
      ['web', '--json'],
      configWith({ rw: { ...RAILWAY_SOURCE, environment: 'nope' } }),
    );
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('environment "nope"');
    expect(result.stderr).toContain('production (env-prod)');
  });

  test('a token Railway rejects exits with the auth code and the RailQL token hint', async () => {
    writeStore([]);
    const result = await run(
      'spans',
      ['web', '--json'],
      configWith({ rw: RAILWAY_SOURCE }),
      { FAKE_RAILWAY_UNAUTHORIZED: '1' },
    );
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('tracing backend rejected the credentials');
    expect(result.stderr).toContain('account or workspace token');
  });

  test('services shows the project and environment, and checks reachability through listServices', async () => {
    writeStore([]);
    const config = configWith({ rw: RAILWAY_SOURCE });
    const json = await run('services', ['--json'], config);
    expect(json.code).toBe(0);
    const document = JSON.parse(json.stdout) as {
      tracing: ReadonlyArray<Record<string, unknown>>;
    };
    expect(document.tracing).toEqual([
      {
        name: 'rw',
        provider: 'railway',
        project: 'proj-1',
        environment: 'production',
        check: { status: 'reachable', services: ['acme-web'] },
      },
    ]);
    expect(queriesSent()[0]).toContain('rollup count by top 49 service');

    const text = await run('services', [], config);
    expect(text.stdout).toContain('railway');
    expect(text.stdout).toContain('proj-1 (production)');
    expect(text.stdout).toContain('reachable');
  });

  test('services reports a rejected token as unauthorized', async () => {
    writeStore([]);
    const result = await run(
      'services',
      ['--json'],
      configWith({ rw: RAILWAY_SOURCE }),
      {
        FAKE_RAILWAY_UNAUTHORIZED: '1',
      },
    );
    const document = JSON.parse(result.stdout) as {
      tracing: ReadonlyArray<{ check: unknown }>;
    };
    expect(document.tracing[0]?.check).toEqual({ status: 'unauthorized' });
  });
});

const jaegerSpan = (
  spanId: string,
  parentSpanId: string | undefined,
  offsetMs: number,
) => ({
  resource: {
    attributes: [{ key: 'service.name', value: { stringValue: 'gateway' } }],
  },
  scopeSpans: [
    {
      spans: [
        {
          traceId: TRACE_ID,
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

const startJaeger = async (resourceSpans: ReadonlyArray<unknown>) => {
  const server = createServer((_request, response) => {
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ result: { resourceSpans } }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => server.close(),
  };
};

describe('trace stitches a Jaeger and a Railway source', () => {
  let jaegerHalf: Awaited<ReturnType<typeof startJaeger>>;

  beforeAll(async () => {
    jaegerHalf = await startJaeger([jaegerSpan(ROOT, undefined, 0)]);
  });

  afterAll(() => jaegerHalf.close());

  const stitchConfig = () =>
    configWith({
      main: { provider: 'jaeger', url: jaegerHalf.url },
      rw: RAILWAY_SOURCE,
    });

  test('the root held by Jaeger and its descendants held by Railway print as one tree', async () => {
    writeStore([railwayTrace(TRACE_ID, '2026-10-15 12:00:00.000')]);
    const result = await run('trace', [TRACE_ID, '--json'], stitchConfig());
    expect(result.code).toBe(0);
    expect(
      result.rows.map((row) => `${row.spanId}@${row.depth}:${row.service}`),
    ).toEqual([
      `${ROOT}@0:gateway`,
      `${API}@1:acme-web`,
      `${WORKER}@2:acme-web`,
    ]);
    expect(result.stderr.split('\n').filter((line) => line !== '')).toEqual([
      'main: 1 span',
      'rw: 2 spans',
    ]);
  });

  test('a Railway source that does not know the trace is a miss, not a failure', async () => {
    writeStore([]);
    const result = await run('trace', [TRACE_ID, '--json'], stitchConfig());
    expect(result.code).toBe(0);
    expect(result.rows).toHaveLength(1);
    expect(result.stderr).toContain('main: 1 span');
    expect(result.stderr).toContain('rw: not found');
  });

  test('a rejected Railway token shows as unauthorized next to the Jaeger half', async () => {
    writeStore([]);
    const result = await run('trace', [TRACE_ID, '--json'], stitchConfig(), {
      FAKE_RAILWAY_UNAUTHORIZED: '1',
    });
    expect(result.code).toBe(0);
    expect(result.rows).toHaveLength(1);
    expect(result.stderr).toContain('rw: unauthorized');
    expect(result.stderr).toContain('account or workspace token');
  });
});
