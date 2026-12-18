import { Effect, Schema } from 'effect';
import {
  type ProviderError,
  ProviderResponseInvalid,
  type RailwayClient,
} from '#/index.js';

export const ZERO_TRACE = '0'.repeat(32);
export const ZERO_SPAN = '0'.repeat(16);

export interface FakeCall {
  readonly operation: string;
  readonly document: string;
  readonly variables: Readonly<Record<string, string | number | undefined>>;
  /** The RailQL string the call carried. */
  readonly query: string;
}

export type FakeReply =
  | { readonly data: unknown }
  | { readonly fail: ProviderError };

export const fakeRailwayClient = (
  respond: (call: FakeCall) => FakeReply,
  calls: Array<FakeCall> = [],
): RailwayClient => ({
  query: (operation, document, variables, schema) => {
    const call = {
      operation,
      document,
      variables,
      query: String(variables.q),
    };
    calls.push(call);
    const reply = respond(call);
    if ('fail' in reply) return Effect.fail(reply.fail);
    return Schema.decodeUnknownEffect(schema)(reply.data).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderResponseInvalid({
            provider: 'railway',
            operation,
            cause,
          }),
      ),
    );
  },
});

export interface FakeSpan {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly service: { readonly id: string; readonly name: string } | null;
  readonly name: string;
  readonly kind?: string;
  readonly status?: string;
  readonly statusMessage?: string;
  readonly timestamp: string;
  readonly duration: number;
  readonly spanAttributes?: Record<string, unknown>;
  readonly resourceAttributes?: Record<string, unknown>;
  readonly events?: ReadonlyArray<unknown>;
}

export interface FakeTrace {
  readonly traceId: string;
  readonly rootServiceId: string | null;
  readonly rootName: string | null;
  readonly startedAt: string;
  readonly duration: number;
  readonly errorCount: number;
  readonly spans: ReadonlyArray<FakeSpan>;
}

const TRACE_COLUMNS = [
  'timestamp',
  'trace_id',
  'root_service',
  'root_name',
  'root_component',
  'root_host',
  'root_path',
  'status',
  'duration',
  'span_count',
  'error_count',
  'started_at',
  'has_edge',
];

const spanCell = (trace: FakeTrace, span: FakeSpan, column: string) => {
  switch (column) {
    case 'timestamp':
      return span.timestamp;
    case 'service':
      return span.service === null ? null : span.service.id;
    case 'name':
      return span.name;
    case 'kind':
      return span.kind ?? 'SERVER';
    case 'status':
      return span.status ?? 'UNSET';
    case 'status_message':
      return span.statusMessage ?? '';
    case 'trace_id':
      return trace.traceId;
    case 'span_id':
      return span.spanId;
    case 'parent_span_id':
      return span.parentSpanId ?? ZERO_SPAN;
    case 'duration':
      return span.duration;
    case 'span_attributes':
      return span.spanAttributes ?? {};
    case 'resource_attributes':
      return span.resourceAttributes ?? {};
    case 'events':
      return span.events ?? [];
    default:
      throw new Error(`fake RailQL has no span column ${column}`);
  }
};

const ms = (timestamp: string) => Date.parse(`${timestamp.replace(' ', 'T')}Z`);

const columnsOf = (document: string): ReadonlyArray<string> => {
  const match = /columns:(\[[^\]]*\])/.exec(document);
  return match?.[1] === undefined ? [] : JSON.parse(match[1]);
};

interface RowsPage {
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{
    readonly values: ReadonlyArray<unknown>;
    readonly display?: ReadonlyArray<string | null>;
  }>;
}

/** Pages like RailQL: newest first, `older` rows from the cursor, and a cursor that points at the last row it returned (inclusive). */
const paged = (page: RowsPage, call: FakeCall, pageCap: number): FakeReply => {
  const cursor = call.variables.c;
  const from = typeof cursor === 'string' ? Number(cursor.slice(1)) : 0;
  const older = Math.min(Number(call.variables.o ?? 100), pageCap);
  const slice = page.rows.slice(from, from + older);
  const end = from + slice.length;
  return {
    data: {
      railqlQuery: {
        columns: page.columns.map((name) => ({ name })),
        rows: slice,
        cursors: { oldest: slice.length === 0 ? null : `c${end - 1}` },
        hasMore: { older: end < page.rows.length },
      },
    },
  };
};

export interface FakeRailwayOptions {
  readonly traces: ReadonlyArray<FakeTrace>;
  /** Most rows one reply holds, to force paging. */
  readonly pageCap?: number;
}

/** Answers the RailQL queries the adapter sends from an in-memory trace store; the filters inside `traces{}` are not interpreted. */
export const railqlFromStore =
  (options: FakeRailwayOptions) =>
  (call: FakeCall): FakeReply => {
    const cap = options.pageCap ?? 5000;
    if (call.query.startsWith('traces{')) {
      const start = ms(
        String(call.variables.s).replace('T', ' ').replace('Z', ''),
      );
      const end =
        call.variables.en === undefined
          ? Number.POSITIVE_INFINITY
          : ms(String(call.variables.en).replace('T', ' ').replace('Z', ''));
      const traces = [...options.traces]
        .filter((trace) => {
          const at = ms(trace.startedAt);
          return at >= start && at < end;
        })
        .sort((left, right) => ms(right.startedAt) - ms(left.startedAt));
      return paged(
        {
          columns: TRACE_COLUMNS,
          rows: traces.map((trace) => ({
            values: [
              trace.startedAt,
              trace.traceId,
              trace.rootServiceId,
              trace.rootName,
              'edge',
              'example.test',
              '/path',
              'OK',
              trace.duration,
              trace.spans.length,
              trace.errorCount,
              trace.startedAt,
              'false',
            ],
          })),
        },
        call,
        cap,
      );
    }
    if (call.query.startsWith('spans{')) {
      const ids = new Set(
        [...call.query.matchAll(/trace_id=([0-9a-f]+)/g)].map(
          (match) => match[1],
        ),
      );
      const columns = columnsOf(call.document);
      const spans = options.traces
        .filter((trace) => ids.has(trace.traceId))
        .flatMap((trace) => trace.spans.map((span) => ({ trace, span })))
        .sort(
          (left, right) => ms(right.span.timestamp) - ms(left.span.timestamp),
        );
      return paged(
        {
          columns,
          rows: spans.map((entry) => ({
            values: columns.map((column) =>
              spanCell(entry.trace, entry.span, column),
            ),
            display: columns.map((column) =>
              column === 'service' ? (entry.span.service?.name ?? null) : null,
            ),
          })),
        },
        call,
        cap,
      );
    }
    throw new Error(`fake RailQL cannot answer ${call.query}`);
  };

export const seriesReply = (
  labels: ReadonlyArray<
    ReadonlyArray<{ key: string; value: string; display: string | null }>
  >,
): FakeReply => ({
  data: { railqlQuery: { series: labels.map((entry) => ({ labels: entry })) } },
});
