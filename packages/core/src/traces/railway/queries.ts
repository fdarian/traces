/** RailQL rejects a query string longer than this. */
export const MAX_QUERY_LENGTH = 4096;
/** The most rows RailQL returns for one `rows.older`. */
export const MAX_ROWS = 5000;
/** RailQL's own default page size. */
export const DEFAULT_LIMIT = 100;
export const RETENTION_DAYS = 30;
/** Railway files every span that lacks propagated trace context under this id. */
export const ZERO_TRACE_ID = '0'.repeat(32);
export const ZERO_SPAN_ID = '0'.repeat(16);

const ROWS_RESULT =
  '... on RailqlRowsResult{columns{name} rows{values display} cursors{oldest} hasMore{older}}';

/**
 * Variables stay scalar (the client's `Variables` type allows nothing else), so
 * `rows` is inline and `columns` is a literal. An unset `$o` / `$c` is dropped
 * by the client and the field falls back to RailQL's default.
 */
export const rowsDocument = (columns?: ReadonlyArray<string>): string =>
  `query($e:String!,$q:String!,$s:DateTime!,$en:DateTime,$o:Int,$c:String){railqlQuery(environmentId:$e,query:$q,startDate:$s,endDate:$en,rows:{older:$o,cursor:$c${
    columns === undefined ? '' : `,columns:${JSON.stringify(columns)}`
  }}){${ROWS_RESULT}}}`;

export const SERIES_DOCUMENT =
  'query($e:String!,$q:String!,$s:DateTime!,$st:Int){railqlQuery(environmentId:$e,query:$q,startDate:$s,stepSeconds:$st){... on RailqlSeriesResult{series{labels{key value display}}}}}';

export const SPAN_COUNT_COLUMNS = ['trace_id', 'span_id', 'service'] as const;

export const SPAN_COLUMNS = [
  'timestamp',
  'service',
  'name',
  'kind',
  'status',
  'status_message',
  'trace_id',
  'span_id',
  'parent_span_id',
  'duration',
  'span_attributes',
  'resource_attributes',
  'events',
] as const;

const BARE_VALUE = /^[A-Za-z0-9_.-]+$/;
const BARE_KEY = /^[A-Za-z0-9_.:]+$/;

const quote = (text: string): string =>
  `"${text.replace(/[\\"]/g, (char) => `\\${char}`)}"`;

const value = (text: string): string =>
  BARE_VALUE.test(text) ? text : quote(text);

const GO_DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
const UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/** The Go-style durations Jaeger takes (`500ms`, `1.5s`, `1m30s`) as milliseconds; RailQL compares `duration` in ms. */
export const parseDurationMs = (text: string): number | undefined => {
  if (!GO_DURATION.test(text)) return undefined;
  let total = 0;
  for (const part of text.matchAll(GO_DURATION_PART)) {
    const amount = part[1];
    const unit = part[2] === undefined ? undefined : UNIT_MS[part[2]];
    if (amount === undefined || unit === undefined) return undefined;
    total += Number(amount) * unit;
  }
  return total;
};

const formatMs = (ms: number): string => String(Number(ms.toFixed(6)));

export interface SearchFilters {
  readonly service: string;
  readonly operation?: string;
  readonly minDurationMs?: number;
  readonly maxDurationMs?: number;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly errorsOnly?: boolean;
}

/** `traces{...}` over the trace's spans; the zero trace id is always excluded. */
export const tracesQuery = (filters: SearchFilters): string => {
  const terms = [
    `-trace_id=${ZERO_TRACE_ID}`,
    `service=${value(filters.service)}`,
  ];
  if (filters.operation !== undefined) {
    terms.push(`name=${value(filters.operation)}`);
  }
  if (filters.errorsOnly === true) terms.push('status=error');
  if (filters.minDurationMs !== undefined) {
    terms.push(`duration>=${formatMs(filters.minDurationMs)}`);
  }
  if (filters.maxDurationMs !== undefined) {
    terms.push(`duration<=${formatMs(filters.maxDurationMs)}`);
  }
  for (const [key, attribute] of Object.entries(filters.attributes ?? {})) {
    terms.push(`@${BARE_KEY.test(key) ? key : quote(key)}=${value(attribute)}`);
  }
  return `traces{${terms.join(' ')}}`;
};

export const spansOfTraceQuery = (traceId: string): string =>
  `spans{trace_id=${traceId}}`;

export const operationsQuery = (service: string): string =>
  `spans{service=${value(service)}} rollup count by top 49 name`;

export const SERVICES_QUERY = 'spans{} rollup count by top 49 service';

/** Splits trace ids into `spans{(trace_id=A OR trace_id=B ...)}` queries that each fit RailQL's length limit. */
export const spansOfTracesQueries = (
  traceIds: ReadonlyArray<string>,
): ReadonlyArray<{
  readonly traceIds: ReadonlyArray<string>;
  readonly query: string;
}> => {
  const prefix = 'spans{(';
  const suffix = ')}';
  const separator = ' OR ';
  const build = (ids: ReadonlyArray<string>) =>
    `${prefix}${ids.map((id) => `trace_id=${id}`).join(separator)}${suffix}`;
  const batches: Array<{ traceIds: Array<string>; query: string }> = [];
  let ids: Array<string> = [];
  for (const id of traceIds) {
    if (ids.length > 0 && build([...ids, id]).length > MAX_QUERY_LENGTH) {
      batches.push({ traceIds: ids, query: build(ids) });
      ids = [];
    }
    ids.push(id);
  }
  if (ids.length > 0) batches.push({ traceIds: ids, query: build(ids) });
  return batches;
};
