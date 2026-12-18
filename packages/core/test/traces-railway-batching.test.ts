import { describe, expect, test } from 'bun:test';
import { Effect, Exit, Option, Schema } from 'effect';
import {
  makeRailwayTraceBackend,
  ProviderRequestError,
  type RailwayClient,
  scanTraceErrors,
  TraceBackendBadResponse,
  TraceNotFound,
} from '#/index.js';
import {
  type FakeCall,
  type FakeReply,
  type FakeTrace,
  fakeRailwayClient,
  railqlFromStore,
  seriesReply,
} from './traces-railway-helpers.ts';

const WEB = { id: 'svc-web', name: 'acme-web' };
const id32 = (n: number) => n.toString(16).padStart(32, '0');
const id16 = (n: number) => n.toString(16).padStart(16, 'b');

/** One span per trace, `spansEach` of them, so a trace's rows identify it. */
const trace = (n: number, spansEach = 1): FakeTrace => ({
  traceId: id32(n),
  rootServiceId: WEB.id,
  rootName: 'GET /users',
  startedAt: '2026-12-18 09:00:00.000',
  duration: 40,
  errorCount: 0,
  spans: Array.from({ length: spansEach }, (_, index) => ({
    spanId: id16(n * 100 + index),
    service: WEB,
    name: `trace-${n}-span-${index}`,
    timestamp: '2026-12-18 09:00:00.000',
    duration: 1,
  })),
});

const concurrently = <A, E>(effects: ReadonlyArray<Effect.Effect<A, E>>) =>
  Effect.all(effects.map(Effect.exit), { concurrency: 'unbounded' });

describe('railway getTrace batching', () => {
  const ids = Array.from({ length: 200 }, (_, index) => index + 1);

  test('concurrent getTrace calls share batched spans queries, each trace getting its own spans', async () => {
    const calls: Array<FakeCall> = [];
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(
        railqlFromStore({ traces: ids.map((n) => trace(n, 2)) }),
        calls,
      ),
      'env-1',
    );
    const exits = await Effect.runPromise(
      concurrently(ids.map((n) => backend.getTrace(id32(n)))),
    );
    // 200 ids of 32 characters do not fit one 4,096-character query.
    expect(calls.length).toBe(Math.ceil(200 / 89));
    expect(calls.every((call) => call.query.length <= 4096)).toBe(true);
    expect(calls.every((call) => call.operation === 'railqlTrace')).toBe(true);
    exits.forEach((exit, index) => {
      const n = ids[index] ?? 0;
      const found = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(found?.traceId).toBe(id32(n));
      expect(found?.spans.map((span) => span.name).sort()).toEqual([
        `trace-${n}-span-0`,
        `trace-${n}-span-1`,
      ]);
    });
  });

  test('a trace with no rows is not found while the others in its batch are found', async () => {
    const calls: Array<FakeCall> = [];
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(
        railqlFromStore({ traces: [trace(1), trace(3)] }),
        calls,
      ),
      'env-1',
    );
    const exits = await Effect.runPromise(
      concurrently([1, 2, 3].map((n) => backend.getTrace(id32(n)))),
    );
    expect(calls.length).toBe(1);
    expect(Exit.isSuccess(exits[0] as Exit.Exit<unknown>)).toBe(true);
    expect(Exit.isSuccess(exits[2] as Exit.Exit<unknown>)).toBe(true);
    const missing = exits[1];
    if (missing === undefined || !Exit.isFailure(missing)) {
      throw new Error('expected a failure');
    }
    expect(Option.getOrThrow(Exit.findErrorOption(missing))).toBeInstanceOf(
      TraceNotFound,
    );
  });

  test('the same id asked twice at once is answered twice from one query', async () => {
    const calls: Array<FakeCall> = [];
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(railqlFromStore({ traces: [trace(1)] }), calls),
      'env-1',
    );
    const exits = await Effect.runPromise(
      concurrently([backend.getTrace(id32(1)), backend.getTrace(id32(1))]),
    );
    expect(exits.every(Exit.isSuccess)).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]?.query.match(/trace_id=/g)?.length).toBe(1);
  });

  test('a failed batch fails every trace in it with the mapped error', async () => {
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(() => ({
        fail: new ProviderRequestError({
          provider: 'railway',
          cause: new Error(
            'railqlTrace: HTTP 200: Too many RailQL queries were requested.',
          ),
        }),
      })),
      'env-1',
    );
    const exits = await Effect.runPromise(
      concurrently([1, 2, 3].map((n) => backend.getTrace(id32(n)))),
    );
    for (const exit of exits) {
      if (!Exit.isFailure(exit)) throw new Error('expected a failure');
      expect(Option.getOrThrow(Exit.findErrorOption(exit))).toBeInstanceOf(
        TraceBackendBadResponse,
      );
    }
  });
});

describe('railway getTrace start of read', () => {
  const searchWindow = {
    service: 'acme-web',
    startTimeMin: '2026-12-18T00:00:00.000000000Z',
    startTimeMax: '2026-12-18T12:00:00.000000000Z',
    limit: 100,
  };

  test('a trace a search listed is read from where it began, not from the whole retention', async () => {
    const calls: Array<FakeCall> = [];
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(
        railqlFromStore({ traces: [trace(1), trace(2)] }),
        calls,
      ),
      'env-1',
    );
    await Effect.runPromise(backend.searchTraces(searchWindow));
    calls.length = 0;
    await Effect.runPromise(
      concurrently([1, 2, 3].map((n) => backend.getTrace(id32(n)))),
    );
    // Trace 3 was never listed, so it is read apart, from the retention start.
    const starts = calls.map((call) => String(call.variables.s)).sort();
    expect(calls.length).toBe(2);
    expect(starts[1]).toBe('2026-12-18T08:59:00.000Z');
    expect(Date.now() - Date.parse(starts[0] ?? '')).toBeGreaterThan(
      29 * 86_400_000,
    );
  });
});

describe('railway errors scan', () => {
  test('reads the error traces in batches, not one query each', async () => {
    const traces = Array.from({ length: 24 }, (_, index) => ({
      ...trace(index + 1),
      errorCount: 1,
    }));
    const calls: Array<FakeCall> = [];
    const backend = makeRailwayTraceBackend(
      fakeRailwayClient(railqlFromStore({ traces }), calls),
      'env-1',
    );
    const result = await Effect.runPromise(
      scanTraceErrors({
        backend,
        service: 'web',
        otelService: 'acme-web',
        since: new Date('2026-12-18T00:00:00Z'),
        until: new Date('2026-12-18T12:00:00Z'),
        maxErrorTraces: 200,
        scanCap: 1000,
        pageSize: 100,
      }),
    );
    const traceReads = calls.filter((call) => call.operation === 'railqlTrace');
    expect(result.errorTraces).toBe(24);
    expect(traceReads.length).toBeLessThan(24);
  });
});

describe('railway query concurrency cap', () => {
  test('never has more than 4 queries in flight, however many commands ask at once', async () => {
    let inFlight = 0;
    let peak = 0;
    let total = 0;
    const client: RailwayClient = {
      query: (_operation, _document, _variables, schema) =>
        Effect.gen(function* () {
          total += 1;
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          yield* Effect.sleep('5 millis');
          inFlight -= 1;
          const reply: FakeReply = seriesReply([]);
          if ('fail' in reply) return yield* Effect.fail(reply.fail);
          return yield* Schema.decodeUnknownEffect(schema)(reply.data).pipe(
            Effect.orDie,
          );
        }),
    };
    const backend = makeRailwayTraceBackend(client, 'env-1');
    await Effect.runPromise(
      Effect.all(
        Array.from({ length: 20 }, () => backend.listServices),
        { concurrency: 'unbounded' },
      ),
    );
    expect(total).toBe(20);
    expect(peak).toBe(4);
  });
});
