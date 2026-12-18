import { describe, expect, test } from 'bun:test';
import { Effect, Exit, Option } from 'effect';
import {
  makeRailwayTraceBackend,
  ProviderAuthError,
  ProviderRequestError,
  scanTraceErrors,
  TraceBackendBadResponse,
  TraceBackendUnauthorized,
  TraceBackendUnreachable,
  TraceNotFound,
  type TraceQuery,
} from '#/index.js';
import {
  type FakeCall,
  type FakeReply,
  type FakeSpan,
  type FakeTrace,
  fakeRailwayClient,
  railqlFromStore,
  seriesReply,
  ZERO_SPAN,
  ZERO_TRACE,
} from './traces-railway-helpers.ts';

const ENVIRONMENT = 'env-1';
const WEB = { id: 'svc-web', name: 'acme-web' };
const API = { id: 'svc-api', name: 'acme-api' };

const query: TraceQuery = {
  service: 'acme-web',
  startTimeMin: '2026-12-18T00:00:00.000000000Z',
  startTimeMax: '2026-12-18T12:00:00.000000000Z',
  limit: 100,
};

const id32 = (n: number) => n.toString(16).padStart(32, '0');
const id16 = (n: number) => n.toString(16).padStart(16, 'b');
const nanos = (iso: string, extra = 0n) =>
  (BigInt(Date.parse(iso)) * 1_000_000n + extra).toString();
const at = (seconds: number, millis = 0) =>
  `2026-12-18 09:00:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;

const span = (n: number, overrides: Partial<FakeSpan> = {}): FakeSpan => ({
  spanId: id16(n),
  service: WEB,
  name: `op-${n}`,
  timestamp: at(n),
  duration: 12.5,
  ...overrides,
});

const trace = (n: number, overrides: Partial<FakeTrace> = {}): FakeTrace => ({
  traceId: id32(n),
  rootServiceId: WEB.id,
  rootName: 'GET /users',
  startedAt: at(n),
  duration: 40,
  errorCount: 0,
  spans: [span(n * 10), span(n * 10 + 1, { service: API })],
  ...overrides,
});

const backendFor = (
  respond: (call: FakeCall) => FakeReply,
  calls: Array<FakeCall> = [],
) => makeRailwayTraceBackend(fakeRailwayClient(respond, calls), ENVIRONMENT);

const storeBackend = (
  traces: ReadonlyArray<FakeTrace>,
  pageCap?: number,
  calls: Array<FakeCall> = [],
) => backendFor(railqlFromStore({ traces, pageCap }), calls);

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const runExit = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromiseExit(effect);

const failure = <A, E>(exit: Exit.Exit<A, E>): unknown => {
  if (!Exit.isFailure(exit)) throw new Error('expected a failure');
  return Option.getOrThrow(Exit.findErrorOption(exit));
};

describe('railway error scan', () => {
  test('an error scan with no errors issues no unfiltered search', async () => {
    const calls: Array<FakeCall> = [];
    const scan = await run(
      scanTraceErrors({
        backend: storeBackend([], undefined, calls),
        service: 'acme-web',
        otelService: 'acme-web',
        since: new Date('2026-12-18T00:00:00.000Z'),
        until: new Date('2026-12-18T12:00:00.000Z'),
        maxErrorTraces: 10,
        scanCap: 1000,
        pageSize: 50,
      }),
    );
    expect(scan.errorTraces).toBe(0);
    const searches = calls.filter((call) => call.query.startsWith('traces{'));
    expect(searches.length).toBeGreaterThan(0);
    for (const search of searches) {
      expect(search.query).toContain('status=error');
    }
  });
});

describe('railway trace search queries', () => {
  test('a bare search filters the service and excludes the zero trace id', async () => {
    const calls: Array<FakeCall> = [];
    await run(storeBackend([], undefined, calls).searchTraces(query));
    expect(calls[0]?.query).toBe(
      `traces{-trace_id=${ZERO_TRACE} service=acme-web}`,
    );
    expect(calls[0]?.variables.e).toBe(ENVIRONMENT);
  });

  test('operation, errors, durations and attributes become RailQL filters', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([], undefined, calls).searchTraces({
        ...query,
        operation: 'GET /users',
        errorsOnly: true,
        minDuration: '1.5s',
        maxDuration: '1m30s',
        attributes: {
          'http.response.status_code': '502',
          'user-id': 'a "b"',
        },
      }),
    );
    expect(calls[0]?.query).toBe(
      `traces{-trace_id=${ZERO_TRACE} service=acme-web name="GET /users" status=error duration>=1500 duration<=90000 @http.response.status_code=502 @"user-id"="a \\"b\\""}`,
    );
  });

  test('the window start is inclusive and the end covers the bound millisecond', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([], undefined, calls).searchTraces({
        ...query,
        startTimeMin: '2026-12-18T00:00:00.123456789Z',
        startTimeMax: '2026-12-18T12:00:00.166000000Z',
      }),
    );
    expect(calls[0]?.variables.s).toBe('2026-12-18T00:00:00.123Z');
    expect(calls[0]?.variables.en).toBe('2026-12-18T12:00:00.167Z');
  });

  test('searchFullTraces leaves out attributes and errorsOnly', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([], undefined, calls).searchFullTraces({
        ...query,
        errorsOnly: true,
        attributes: { a: 'b' },
      }),
    );
    expect(calls[0]?.query).toBe(
      `traces{-trace_id=${ZERO_TRACE} service=acme-web}`,
    );
  });

  test('searchTagged is always Some and applies the tags', async () => {
    const calls: Array<FakeCall> = [];
    const tagged = await run(
      storeBackend([trace(1)], undefined, calls).searchTagged({
        ...query,
        attributes: { a: 'b' },
        errorsOnly: true,
      }),
    );
    expect(Option.isSome(tagged)).toBe(true);
    expect(calls[0]?.query).toContain('status=error @a=b');
  });

  test('a duration that is not a duration is a bad request', async () => {
    const exit = await runExit(
      storeBackend([]).searchTraces({ ...query, minDuration: 'soon' }),
    );
    const error = failure(exit);
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).status).toBe(400);
  });

  test('a query past the RailQL length limit is rejected before it is sent', async () => {
    const calls: Array<FakeCall> = [];
    const attributes = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [
        `key.${index}`,
        'x'.repeat(20),
      ]),
    );
    const exit = await runExit(
      storeBackend([], undefined, calls).searchTraces({ ...query, attributes }),
    );
    expect(failure(exit)).toBeInstanceOf(TraceBackendBadResponse);
    expect(calls).toHaveLength(0);
  });

  test('a service RailQL does not know is a bad request that names the fix', async () => {
    const unknown: FakeReply = {
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error(
          'probe: HTTP 200: No service named `acme-web` in this environment.',
        ),
      }),
    };
    const backend = backendFor(() => unknown);
    const failures = [
      failure(await runExit(backend.searchTraces(query))),
      failure(await runExit(backend.searchFullTraces(query))),
      failure(await runExit(backend.searchTagged(query))),
      failure(await runExit(backend.listOperations('acme-web'))),
    ];
    for (const error of failures) {
      expect(error).toBeInstanceOf(TraceBackendBadResponse);
      expect((error as TraceBackendBadResponse).status).toBe(400);
      expect((error as TraceBackendBadResponse).body).toContain(
        'No service named',
      );
      expect((error as TraceBackendBadResponse).hint).toContain(
        'traces services',
      );
    }
  });
});

describe('railway trace summaries', () => {
  test('counts spans per Railway service and names the root service', async () => {
    const traces = [
      trace(1, {
        errorCount: 1,
        spans: [
          span(10),
          span(11, { service: API }),
          span(12, { service: API }),
        ],
      }),
    ];
    const summaries = await run(storeBackend(traces).searchTraces(query));
    expect(summaries).toEqual([
      {
        traceId: id32(1),
        rootService: 'acme-web',
        rootOperation: 'GET /users',
        spanCount: 3,
        errorSpanCount: 1,
        services: [
          { name: 'acme-api', spanCount: 2 },
          { name: 'acme-web', spanCount: 1 },
        ],
        startTimeUnixNano: String(
          Date.parse('2026-12-18T09:00:01.000Z') * 1_000_000,
        ),
        durationMs: 40,
      },
    ]);
  });

  test('a trace without a root service or name has an unknown root', async () => {
    const summaries = await run(
      storeBackend([
        trace(1, { rootServiceId: null, rootName: null }),
      ]).searchTraces(query),
    );
    expect(summaries[0]?.rootService).toBe('unknown');
    expect(summaries[0]?.rootOperation).toBe('unknown');
  });

  test('pages past the inclusive cursor without double counting', async () => {
    const calls: Array<FakeCall> = [];
    const traces = Array.from({ length: 12 }, (_, index) =>
      trace(index + 1, {
        spans: Array.from({ length: 7 }, (_, spanIndex) =>
          span((index + 1) * 100 + spanIndex, {
            timestamp: at(index + 1, spanIndex),
          }),
        ),
      }),
    );
    const summaries = await run(
      storeBackend(traces, 5, calls).searchTraces({ ...query, limit: 12 }),
    );
    expect(summaries.map((summary) => summary.traceId)).toEqual(
      traces.map((entry) => entry.traceId).reverse(),
    );
    expect(
      summaries.every(
        (summary) =>
          summary.services.length === 1 && summary.services[0]?.spanCount === 7,
      ),
    ).toBe(true);
    const traceCalls = calls.filter((call) => call.query.startsWith('traces{'));
    expect(traceCalls.map((call) => call.variables.o)).toEqual([12, 8, 4]);
    expect(traceCalls.map((call) => call.variables.c)).toEqual([
      undefined,
      'c4',
      'c8',
    ]);
  });

  test('never asks for more rows per page than RailQL allows', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([trace(1)], undefined, calls).searchTraces({
        ...query,
        limit: 6000,
      }),
    );
    expect(calls[0]?.variables.o).toBe(5000);
  });

  test('batches the span lookup so every query stays under 4,096 characters', async () => {
    const calls: Array<FakeCall> = [];
    const traces = Array.from({ length: 300 }, (_, index) =>
      trace(index + 1, {
        startedAt: `2026-12-18 09:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000`,
        spans: [
          span(index + 1, {
            timestamp: `2026-12-18 09:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000`,
          }),
        ],
      }),
    );
    const summaries = await run(
      storeBackend(traces, undefined, calls).searchTraces({
        ...query,
        limit: 300,
      }),
    );
    expect(summaries).toHaveLength(300);
    const spanCalls = calls.filter((call) => call.query.startsWith('spans{'));
    expect(spanCalls.length).toBeGreaterThan(1);
    expect(
      Math.max(...spanCalls.map((call) => call.query.length)),
    ).toBeLessThan(4096);
    const asked = spanCalls.flatMap((call) =>
      [...call.query.matchAll(/trace_id=([0-9a-f]+)/g)].map(
        (match) => match[1],
      ),
    );
    expect(new Set(asked).size).toBe(300);
    expect(summaries.every((summary) => summary.spanCount === 1)).toBe(true);
  });
});

describe('railway getTrace', () => {
  const full = trace(7, {
    spans: [
      span(70, {
        timestamp: '2026-12-18 09:00:07.250',
        duration: 20.5,
        kind: 'SERVER',
        status: 'ERROR',
        statusMessage: 'boom',
        spanAttributes: { 'http.route': '/users' },
        resourceAttributes: { 'service.name': 'acme-web' },
        events: [
          {
            timestamp: '2026-12-18 09:00:07.300',
            name: 'exception',
            attributes: { 'exception.type': 'Boom' },
          },
        ],
      }),
      span(71, {
        parentSpanId: id16(70),
        service: API,
        timestamp: '2026-12-18 09:00:07.260',
        duration: 0.757247,
        kind: 'CLIENT',
        status: 'UNSET',
      }),
    ],
  });

  test('maps spans: root, kind, status, attributes, resource, events, nanos', async () => {
    const calls: Array<FakeCall> = [];
    const result = await run(
      storeBackend([full], undefined, calls).getTrace(id32(7)),
    );
    expect(calls[0]?.query).toBe(`spans{(trace_id=${id32(7)})}`);
    expect(result.traceId).toBe(id32(7));
    const root = result.spans[0];
    const child = result.spans[1];
    expect(root).toEqual({
      traceId: id32(7),
      spanId: id16(70),
      parentSpanId: undefined,
      name: 'op-70',
      kind: 'server',
      startTimeUnixNano: nanos('2026-12-18T09:00:07.250Z'),
      endTimeUnixNano: nanos('2026-12-18T09:00:07.250Z', 20_500_000n),
      durationMs: 20.5,
      status: { code: 'error', message: 'boom' },
      attributes: [{ key: 'http.route', value: '/users' }],
      events: [
        {
          name: 'exception',
          timestamp: Date.parse('2026-12-18T09:00:07.300Z'),
          attributes: [{ key: 'exception.type', value: 'Boom' }],
        },
      ],
      resource: {
        serviceName: 'acme-web',
        attributes: [{ key: 'service.name', value: 'acme-web' }],
      },
    });
    expect(child?.parentSpanId).toBe(id16(70));
    expect(child?.kind).toBe('client');
    expect(child?.status).toEqual({ code: 'unset', message: undefined });
    expect(child?.resource.serviceName).toBe('acme-api');
    expect(child?.endTimeUnixNano).toBe(
      nanos('2026-12-18T09:00:07.260Z', 757_247n),
    );
  });

  test('uses the Railway service name even when the resource says otherwise', async () => {
    const result = await run(
      storeBackend([
        trace(1, {
          spans: [
            span(10, {
              resourceAttributes: { 'service.name': 'railway-edge' },
            }),
          ],
        }),
      ]).getTrace(id32(1)),
    );
    expect(result.spans[0]?.resource.serviceName).toBe('acme-web');
  });

  test('looks back the 30 day retention', async () => {
    const calls: Array<FakeCall> = [];
    const before = Date.now();
    await run(storeBackend([full], undefined, calls).getTrace(id32(7)));
    const start = Date.parse(String(calls[0]?.variables.s));
    expect(Math.abs(before - start - 30 * 86_400_000)).toBeLessThan(60_000);
  });

  test('pages through a trace with more spans than one reply holds', async () => {
    const spans = Array.from({ length: 13 }, (_, index) =>
      span(index + 1, { timestamp: at(index) }),
    );
    const result = await run(
      storeBackend([trace(1, { spans })], 5).getTrace(id32(1)),
    );
    expect(result.spans.map((entry) => entry.spanId).sort()).toEqual(
      spans.map((entry) => entry.spanId).sort(),
    );
  });

  test('an unknown id has no rows', async () => {
    const exit = await runExit(storeBackend([]).getTrace(id32(9)));
    expect(failure(exit)).toBeInstanceOf(TraceNotFound);
  });

  test('the zero id and a non-hex id are not found and never reach RailQL', async () => {
    const calls: Array<FakeCall> = [];
    const backend = storeBackend([trace(1)], undefined, calls);
    for (const id of [ZERO_TRACE, 'not a trace} OR service=x']) {
      expect(failure(await runExit(backend.getTrace(id)))).toBeInstanceOf(
        TraceNotFound,
      );
    }
    expect(calls).toHaveLength(0);
  });
});

describe('railway searchFullTraces', () => {
  test('fetches the spans of the found traces, newest trace first', async () => {
    const calls: Array<FakeCall> = [];
    const traces = [trace(1), trace(2)];
    const result = await run(
      storeBackend(traces, undefined, calls).searchFullTraces(query),
    );
    expect(result.map((entry) => entry.traceId)).toEqual([id32(2), id32(1)]);
    expect(result[0]?.spans).toHaveLength(2);
    expect(result[0]?.spans[0]?.parentSpanId).toBeUndefined();
    expect(
      calls.filter((call) => call.query.startsWith('spans{')),
    ).toHaveLength(1);
  });
});

describe('span reads after a search', () => {
  const spanReads = (calls: ReadonlyArray<FakeCall>) =>
    calls.filter((call) => call.query.startsWith('spans{'));

  test('searchFullTraces reads spans from a margin before the oldest start', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([trace(1), trace(2)], undefined, calls).searchFullTraces(
        query,
      ),
    );
    expect(spanReads(calls).map((call) => call.variables.s)).toEqual([
      '2026-12-18T08:59:01.000Z',
    ]);
  });

  test('searchTraces counts spans from a margin before the oldest start', async () => {
    const calls: Array<FakeCall> = [];
    await run(
      storeBackend([trace(1), trace(2)], undefined, calls).searchTraces(query),
    );
    expect(spanReads(calls).map((call) => call.variables.s)).toEqual([
      '2026-12-18T08:59:01.000Z',
    ]);
  });

  test('the margin does not reach past the retention', async () => {
    const calls: Array<FakeCall> = [];
    const startedAt = new Date(Date.now() - 30 * 86_400_000 + 10_000)
      .toISOString()
      .replace('T', ' ')
      .replace('Z', '');
    const old = trace(1, {
      startedAt,
      spans: [span(10, { timestamp: startedAt })],
    });
    await run(
      storeBackend([old], undefined, calls).searchFullTraces({
        ...query,
        startTimeMin: new Date(Date.now() - 31 * 86_400_000).toISOString(),
        startTimeMax: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    );
    const start = Date.parse(String(spanReads(calls)[0]?.variables.s));
    expect(Math.abs(Date.now() - start - 30 * 86_400_000)).toBeLessThan(5_000);
  });
});

describe('railway services and operations', () => {
  const label = (key: string, value: string, display: string | null) => [
    { key, value, display },
  ];

  test('listServices reads the display names and drops the "other" series', async () => {
    const calls: Array<FakeCall> = [];
    const backend = backendFor((call) => {
      expect(call.query).toBe('spans{} rollup count by top 49 service');
      expect(call.variables.st).toBe(30 * 86_400);
      return seriesReply([
        label('service', 'svc-web', 'acme-web'),
        label('service', 'svc-api', 'acme-api'),
        [],
      ]);
    }, calls);
    expect(await run(backend.listServices)).toEqual(['acme-web', 'acme-api']);
  });

  test('listOperations rolls up the span names of one service', async () => {
    const backend = backendFor((call) => {
      expect(call.query).toBe(
        'spans{service=acme-web} rollup count by top 49 name',
      );
      return seriesReply([
        label('name', 'GET /users', null),
        label('name', 'db.query', null),
        [],
      ]);
    });
    expect(await run(backend.listOperations('acme-web'))).toEqual([
      'GET /users',
      'db.query',
    ]);
  });
});

describe('railway errors', () => {
  const auth: FakeReply = {
    fail: new ProviderAuthError({ provider: 'railway', hint: 'rejected' }),
  };

  test('a rejected token is unauthorized, with the token and environment hint', async () => {
    const backend = backendFor(() => auth);
    const errors = [
      failure(await runExit(backend.listServices)),
      failure(await runExit(backend.searchTraces(query))),
      failure(await runExit(backend.getTrace(id32(1)))),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(TraceBackendUnauthorized);
      expect((error as TraceBackendUnauthorized).status).toBe(401);
      expect((error as TraceBackendUnauthorized).hint).toContain(
        'account or workspace token',
      );
      expect((error as TraceBackendUnauthorized).hint).toContain('environment');
    }
  });

  test('a transport failure is unreachable', async () => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error('connection refused'),
      }),
    }));
    expect(failure(await runExit(backend.listServices))).toBeInstanceOf(
      TraceBackendUnreachable,
    );
  });

  test('a GraphQL error is a bad response carrying the status and message', async () => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error('railqlServices: HTTP 200: query is invalid'),
      }),
    }));
    const error = failure(await runExit(backend.listServices));
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).status).toBe(200);
    expect((error as TraceBackendBadResponse).body).toBe('query is invalid');
  });

  test('a rate-limited query says to wait, not to check the project', async () => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error(
          'railqlTrace: HTTP 200: Too many RailQL queries were requested. Please retry in 60 seconds.',
        ),
      }),
    }));
    const error = failure(await runExit(backend.listServices));
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).hint).toContain('wait a minute');
  });

  test.each([
    ['railway api failed: Too many RailQL queries were requested.'],
    ['rate limited by Railway'],
  ])('%s is a 429 that says to wait', async (message) => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error(message),
      }),
    }));
    const error = failure(await runExit(backend.listServices));
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).status).toBe(429);
    expect((error as TraceBackendBadResponse).hint).toContain('wait a minute');
  });

  test('a GraphQL error from the railway CLI is a bad response carrying the detail', async () => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error('railway api failed: query is invalid'),
      }),
    }));
    const error = failure(await runExit(backend.listServices));
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).status).toBe(200);
    expect((error as TraceBackendBadResponse).body).toBe('query is invalid');
  });

  test('an unknown service from the railway CLI gets the service hint', async () => {
    const backend = backendFor(() => ({
      fail: new ProviderRequestError({
        provider: 'railway',
        cause: new Error(
          'railway api failed: No service named `acme-web` in this environment.',
        ),
      }),
    }));
    const error = failure(await runExit(backend.searchTraces(query)));
    expect(error).toBeInstanceOf(TraceBackendBadResponse);
    expect((error as TraceBackendBadResponse).status).toBe(400);
    expect((error as TraceBackendBadResponse).hint).toContain(
      'traces services',
    );
  });

  test('a reply that does not match the expected shape is a bad response', async () => {
    const backend = backendFor(() => ({
      data: { railqlQuery: { rows: 'no' } },
    }));
    expect(failure(await runExit(backend.searchTraces(query)))).toBeInstanceOf(
      TraceBackendBadResponse,
    );
  });

  test('a span with an unreadable timestamp is a bad response, not a crash', async () => {
    const bad = trace(1, { spans: [span(10, { timestamp: 'yesterday' })] });
    const exit = await runExit(storeBackend([bad]).getTrace(id32(1)));
    expect(failure(exit)).toBeInstanceOf(TraceBackendBadResponse);
  });
});
