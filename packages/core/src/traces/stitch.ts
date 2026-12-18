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

/** What one source contributed; `spanCount` counts the spans it returned, duplicates included. */
export type StitchOutcome =
  | {
      readonly _tag: 'found';
      readonly source: string;
      readonly spanCount: number;
    }
  | { readonly _tag: 'notFound'; readonly source: string }
  | {
      readonly _tag: 'failed';
      readonly source: string;
      readonly error: StitchFailure;
    };

export interface StitchedTrace {
  readonly trace: Trace;
  /** One per source, in the order the sources were given. */
  readonly outcomes: ReadonlyArray<StitchOutcome>;
}

/**
 * Asks every source for the trace and merges the spans, keeping the first copy
 * of a span ID in source order. A source that answers with spans is enough: the
 * others' misses and failures are reported in `outcomes`, not raised. Fails
 * with `TraceNotFound` when every source missed, and with the first failed
 * source's error when no spans were found and any source failed.
 */
export const stitchTrace = (
  sources: ReadonlyArray<StitchSource>,
  traceId: string,
): Effect.Effect<StitchedTrace, TraceNotFound | StitchFailure> =>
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

    if (resolvedTraceId === undefined) {
      for (const outcome of outcomes) {
        if (outcome._tag === 'failed') return yield* outcome.error;
      }
      return yield* new TraceNotFound({ traceId });
    }
    return { trace: { traceId: resolvedTraceId, spans }, outcomes };
  });
