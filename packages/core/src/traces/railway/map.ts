import {
  type AttributeValue,
  type Span,
  type SpanEvent,
  type TraceSummary,
  UNKNOWN_ROOT,
} from '../../model.js';
import { normalizeStatusCode } from '../../normalize.js';
import { normalizeSpanKind } from '../span-rows.js';
import { ZERO_SPAN_ID } from './queries.js';
import {
  railwayTimestampMs,
  type SpanRecord,
  type TraceListRow,
} from './schema.js';

const NANOS_PER_MS = 1_000_000n;

/** RailQL timestamps carry milliseconds only, so a start is `ms * 1e6` nanos. */
const startNanos = (timestamp: string): bigint =>
  BigInt(railwayTimestampMs(timestamp)) * NANOS_PER_MS;

const attributesOf = (
  map: Readonly<Record<string, unknown>> | null,
): ReadonlyArray<AttributeValue> =>
  map === null
    ? []
    : Object.entries(map).map((entry) => ({
        key: entry[0],
        value: entry[1],
      }));

/**
 * The Railway service name, not OTel `service.name` (edge spans report
 * `railway-edge`): RailQL's `service=` filter and the CLI's service listing
 * speak Railway names. A service RailQL cannot name keeps its id.
 */
export const serviceNameOf = (
  display: string | null,
  id: string | null,
): string => display ?? id ?? UNKNOWN_ROOT;

export const mapSpan = (record: SpanRecord): Span => {
  const start = startNanos(record.timestamp);
  const end = start + BigInt(Math.round(record.duration * 1e6));
  const events: ReadonlyArray<SpanEvent> = (record.events ?? []).map(
    (event) => ({
      name: event.name,
      timestamp: railwayTimestampMs(event.timestamp),
      attributes: attributesOf(event.attributes),
    }),
  );
  return {
    traceId: record.trace_id,
    spanId: record.span_id,
    parentSpanId:
      record.parent_span_id === null || record.parent_span_id === ZERO_SPAN_ID
        ? undefined
        : record.parent_span_id,
    name: record.name,
    kind: normalizeSpanKind(record.kind),
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: end.toString(),
    durationMs: record.duration,
    status: {
      code: normalizeStatusCode(record.status.toLowerCase()),
      message:
        record.status_message === null || record.status_message === ''
          ? undefined
          : record.status_message,
    },
    attributes: attributesOf(record.span_attributes),
    events,
    resource: {
      serviceName: serviceNameOf(record.service_display, record.service),
      attributes: attributesOf(record.resource_attributes),
    },
  };
};

export const mapTraceSummary = (
  row: TraceListRow,
  /** Span counts per Railway service name, in first-seen order. */
  services: ReadonlyMap<string, number>,
  /** The name of `row.root_service`, which RailQL gives as an id. */
  rootServiceName: string | undefined,
): TraceSummary => ({
  traceId: row.trace_id,
  rootService: rootServiceName ?? UNKNOWN_ROOT,
  rootOperation:
    row.root_name === null || row.root_name === ''
      ? UNKNOWN_ROOT
      : row.root_name,
  spanCount: row.span_count,
  errorSpanCount: row.error_count,
  services: Array.from(services, (entry) => ({
    name: entry[0],
    spanCount: entry[1],
  })),
  startTimeUnixNano: startNanos(row.started_at).toString(),
  durationMs: row.duration,
});
