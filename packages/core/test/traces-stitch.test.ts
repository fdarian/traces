import { describe, expect, test } from 'bun:test';
import { Effect, Exit } from 'effect';
import {
  type Span,
  stitchTrace,
  TraceBackendBadResponse,
  type TraceBackendInterface,
  TraceBackendUnauthorized,
  TraceBackendUnreachable,
  TraceNotFound,
} from '#/index.js';

const TRACE_ID = 'a042d0ba5f0e4b9c8d7e6f5a4b3c2d1e';
const BASE_NANO = 1_791_800_000_000_000_000n;

const span = (spanId: string, parentSpanId?: string): Span => ({
  traceId: TRACE_ID,
  spanId,
  ...(parentSpanId === undefined ? {} : { parentSpanId }),
  name: `op-${spanId}`,
  kind: 'server',
  startTimeUnixNano: BASE_NANO.toString(),
  endTimeUnixNano: (BASE_NANO + 1_000_000n).toString(),
  durationMs: 1,
  status: { code: 'unset' },
  attributes: [],
  events: [],
  resource: { serviceName: 'svc', attributes: [] },
});

const backendOf = (
  getTrace: TraceBackendInterface['getTrace'],
): TraceBackendInterface => {
  const unused = () => Effect.die('not used by stitch');
  return {
    listServices: unused(),
    listOperations: unused,
    searchTraces: unused,
    searchFullTraces: unused,
    searchTagged: unused,
    getTrace,
  };
};

const holding = (...spans: ReadonlyArray<Span>) =>
  backendOf((traceId) => Effect.succeed({ traceId, spans }));
const missing = backendOf((traceId) => new TraceNotFound({ traceId }));
const unreachable = (message: string) =>
  backendOf(() => new TraceBackendUnreachable({ cause: new Error(message) }));

const stitch = (sources: Record<string, TraceBackendInterface>) =>
  stitchTrace(
    Object.entries(sources).map(([name, backend]) => ({ name, backend })),
    TRACE_ID,
  );

describe('stitchTrace', () => {
  test('merges the spans of every source that has some, in source order', async () => {
    const result = await Effect.runPromise(
      stitch({
        main: holding(span('root'), span('a', 'root')),
        eu: holding(span('b', 'a')),
      }),
    );
    expect(result.trace.traceId).toBe(TRACE_ID);
    expect(result.trace.spans.map((s) => s.spanId)).toEqual(['root', 'a', 'b']);
    expect(result.outcomes).toEqual([
      { _tag: 'found', source: 'main', spanCount: 2 },
      { _tag: 'found', source: 'eu', spanCount: 1 },
    ]);
  });

  test('drops a span id seen twice, keeping the first source copy and counting what each returned', async () => {
    const first = { ...span('shared'), name: 'from-main' };
    const second = { ...span('shared'), name: 'from-eu' };
    const result = await Effect.runPromise(
      stitch({ main: holding(first), eu: holding(second, span('only-eu')) }),
    );
    expect(result.trace.spans.map((s) => s.name)).toEqual([
      'from-main',
      'op-only-eu',
    ]);
    expect(result.outcomes).toEqual([
      { _tag: 'found', source: 'main', spanCount: 1 },
      { _tag: 'found', source: 'eu', spanCount: 2 },
    ]);
  });

  test('a miss is an outcome, not a failure, while another source has spans', async () => {
    const result = await Effect.runPromise(
      stitch({ main: holding(span('root')), staging: missing }),
    );
    expect(result.trace.spans).toHaveLength(1);
    expect(result.outcomes.map((o) => `${o.source}:${o._tag}`)).toEqual([
      'main:found',
      'staging:notFound',
    ]);
  });

  test('a failure is an outcome carrying its error while another source has spans', async () => {
    const result = await Effect.runPromise(
      stitch({ main: holding(span('root')), eu: unreachable('down') }),
    );
    expect(result.trace.spans).toHaveLength(1);
    const failed = result.outcomes[1];
    expect(failed?._tag).toBe('failed');
    if (failed?._tag === 'failed') {
      expect(failed.source).toBe('eu');
      expect(failed.error).toBeInstanceOf(TraceBackendUnreachable);
    }
  });

  test('every source missing fails with TraceNotFound', async () => {
    const exit = await Effect.runPromiseExit(
      stitch({ main: missing, staging: missing }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : null;
    expect(failure?._tag === 'Some' && failure.value).toBeInstanceOf(
      TraceNotFound,
    );
  });

  test('no spans and a failure fails with the first failed source error, even after a miss', async () => {
    const unauthorized = backendOf(
      () => new TraceBackendUnauthorized({ status: 401, url: 'http://x' }),
    );
    const badResponse = backendOf(
      () =>
        new TraceBackendBadResponse({
          cause: new Error('bad'),
          status: 502,
          body: '',
        }),
    );
    const exit = await Effect.runPromiseExit(
      stitch({ a: missing, b: unauthorized, c: badResponse }),
    );
    const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : null;
    expect(failure?._tag === 'Some' && failure.value).toBeInstanceOf(
      TraceBackendUnauthorized,
    );
  });

  test('a source that is not found is not a failure, so a miss plus a failure raises the failure', async () => {
    const exit = await Effect.runPromiseExit(
      stitch({ a: missing, b: unreachable('down') }),
    );
    const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : null;
    expect(failure?._tag === 'Some' && failure.value).toBeInstanceOf(
      TraceBackendUnreachable,
    );
  });

  test('queries every source concurrently', async () => {
    const events: Array<string> = [];
    const slow = (name: string) =>
      backendOf((traceId) =>
        Effect.gen(function* () {
          events.push(`start:${name}`);
          yield* Effect.sleep('10 millis');
          events.push(`end:${name}`);
          return { traceId, spans: [span(name)] };
        }),
      );
    await Effect.runPromise(
      stitch({ a: slow('a'), b: slow('b'), c: slow('c') }),
    );
    expect(events.slice(0, 3)).toEqual(['start:a', 'start:b', 'start:c']);
  });
});
