import { Effect, Option } from 'effect';
import type { TraceBackend } from '../backend.js';
import {
  type TraceBackendBadResponse,
  type TraceBackendUnauthorized,
  type TraceBackendUnreachable,
  TraceNotFound,
} from '../errors.js';
import type { Span, Trace } from '../model.js';

export type StitchFailure =
  | TraceBackendUnreachable
  | TraceBackendBadResponse
  | TraceBackendUnauthorized;

export interface StitchSource {
  readonly name: string;
  readonly backend: TraceBackend;
}

/**
 * What one source contributed; `spanCount` counts the spans it returned,
 * duplicates included. `E` is what a failed source carries: callers that
 * fail sources before they are asked (a backend that cannot be built) widen it.
 */
export type StitchOutcome<E = StitchFailure> =
  | {
      readonly _tag: 'found';
      readonly source: string;
      readonly spanCount: number;
    }
  | { readonly _tag: 'notFound'; readonly source: string }
  | {
      readonly _tag: 'failed';
      readonly source: string;
      readonly error: E;
    };

export interface StitchedTrace<E = StitchFailure> {
  /** None when no source returned spans. */
  readonly trace: Option.Option<Trace>;
  /** One per source, in the order the sources were given. */
  readonly outcomes: ReadonlyArray<StitchOutcome<E>>;
}

/**
 * Asks every source for the trace and merges the spans, keeping the first copy
 * of a span ID in source order. Never fails: misses and failures are reported
 * in `outcomes`; `stitchResult` decides whether they amount to an error.
 */
export const stitchTrace = (
  sources: ReadonlyArray<StitchSource>,
  traceId: string,
): Effect.Effect<StitchedTrace> =>
  Effect.gen(function* () {
    const results = yield* Effect.forEach(
      sources,
      (source) =>
        source.backend.getTrace(traceId).pipe(
          Effect.map(Option.some),
          Effect.catchTag('TraceNotFound', () => Effect.succeed(Option.none())),
          Effect.result,
          Effect.map((result) => ({ source: source.name, result })),
        ),
      { concurrency: 'unbounded' },
    );

    const outcomes: Array<StitchOutcome> = [];
    const spans: Array<Span> = [];
    const seen = new Set<string>();
    let resolvedTraceId: string | undefined;
    for (const entry of results) {
      if (entry.result._tag === 'Failure') {
        outcomes.push({
          _tag: 'failed',
          source: entry.source,
          error: entry.result.failure,
        });
        continue;
      }
      const found = entry.result.success;
      if (Option.isNone(found)) {
        outcomes.push({ _tag: 'notFound', source: entry.source });
        continue;
      }
      const trace = found.value;
      outcomes.push({
        _tag: 'found',
        source: entry.source,
        spanCount: trace.spans.length,
      });
      resolvedTraceId ??= trace.traceId;
      for (const span of trace.spans) {
        if (seen.has(span.spanId)) continue;
        seen.add(span.spanId);
        spans.push(span);
      }
    }

    return {
      trace:
        resolvedTraceId === undefined
          ? Option.none()
          : Option.some({ traceId: resolvedTraceId, spans }),
      outcomes,
    };
  });

/**
 * The trace when any source returned spans: the others' misses and failures
 * are not errors then. Otherwise fails with `TraceNotFound` when every source
 * missed, and with the first failed source's error (in source order) when any
 * source failed.
 */
export const stitchResult = <E>(
  stitched: StitchedTrace<E>,
  traceId: string,
): Effect.Effect<Trace, TraceNotFound | E> =>
  Effect.gen(function* () {
    if (Option.isSome(stitched.trace)) return stitched.trace.value;
    for (const outcome of stitched.outcomes) {
      if (outcome._tag === 'failed') return yield* Effect.fail(outcome.error);
    }
    return yield* new TraceNotFound({ traceId });
  });
