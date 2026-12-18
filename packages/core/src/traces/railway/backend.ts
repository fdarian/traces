import {
  Clock,
  Effect,
  Exit,
  Option,
  Request,
  RequestResolver,
  Schema,
  Semaphore,
} from 'effect';
import type { TraceBackend, TraceQuery } from '../../backend.js';
import {
  TraceBackendBadResponse,
  TraceBackendUnauthorized,
  TraceBackendUnreachable,
  TraceNotFound,
} from '../../errors.js';
import {
  type ProviderError,
  ProviderResponseInvalid,
} from '../../logs/errors.js';
import type { RailwayClient } from '../../logs/railway/client.js';
import type { Span, Trace, TraceSummary } from '../../model.js';
import { mapSpan, mapTraceSummary, serviceNameOf } from './map.js';
import {
  DEFAULT_LIMIT,
  MAX_QUERY_LENGTH,
  MAX_ROWS,
  operationsQuery,
  parseDurationMs,
  RETENTION_DAYS,
  rowsDocument,
  SERIES_DOCUMENT,
  SERVICES_QUERY,
  type SearchFilters,
  SPAN_COLUMNS,
  SPAN_COUNT_COLUMNS,
  spansOfTracesQueries,
  tracesQuery,
} from './queries.js';
import {
  RowsData,
  railwayTimestampMs,
  SeriesData,
  SpanRecord,
  SpanServiceRow,
  TraceListRow,
} from './schema.js';

const PROVIDER = 'railway' as const;
const MS_PER_DAY = 86_400_000;
/** Span batches fetched at once: RailQL's rate limits are unobserved, so stay modest. */
const BATCH_CONCURRENCY = 3;
/** RailQL allows 16 concurrent queries per workspace, shared with every other command and backend. */
const MAX_IN_FLIGHT_QUERIES = 4;
/** A known trace start is widened by this much: spans may begin a little before the `started_at` the trace list reports. */
const START_MARGIN_MS = 60_000;

/** Where to start reading the spans of traces first seen at `earliestMs`: back by the margin, but no further than the 30 days RailQL keeps. */
const spansReadStartMs = (earliestMs: number, nowMs: number): number =>
  Math.max(nowMs - RETENTION_DAYS * MS_PER_DAY, earliestMs - START_MARGIN_MS);

const UNAUTHORIZED_HINT =
  'RailQL needs a Railway account or workspace token: project tokens are rejected. A wrong environment id also answers "Not Authorized", so check the environment too';

/** A failure inside the adapter: the client's, or our own bad request or response. */
type RailwayFailure = ProviderError | TraceBackendBadResponse;

type BackendFailure =
  | TraceBackendUnreachable
  | TraceBackendBadResponse
  | TraceBackendUnauthorized;

const HTTP_FAILURE_HINT =
  "Railway's API refused the request; check the trace source's project and environment, and retry if the status is 5xx";

const RATE_LIMIT_HINT =
  'Railway rate-limits RailQL per workspace (300 queries a minute); wait a minute and retry, or narrow --since so fewer traces are read';

const UNKNOWN_SERVICE_HINT =
  'the service name is not a Railway service name in this environment; `traces services` lists the names (set "otelService" on the service entry to use another)';

/** RailQL answers a filter on a service it does not know with an error, where Jaeger answers with nothing. */
const UNKNOWN_SERVICE = /No service named/;

const HTTP_FAILURE = /^[^:]+: HTTP (\d{3}): ([\s\S]*)$/;

/** What the `railway api` transport reports for a failed query, GraphQL errors included. */
const CLI_FAILURE = /^railway api failed: ([\s\S]*)$/;

/** The HTTP client's 429 message, and RailQL's own error text (which either transport can carry). */
const RATE_LIMITED = /Too many RailQL queries|rate limited by Railway/i;

const toBackendError =
  (environmentId: string) =>
  (error: RailwayFailure): BackendFailure => {
    switch (error._tag) {
      case 'TraceBackendBadResponse':
        return error;
      case 'ProviderAuthError':
        return new TraceBackendUnauthorized({
          status: 401,
          url: `railway:environment/${environmentId}`,
          hint: UNAUTHORIZED_HINT,
        });
      case 'ProviderRequestError': {
        const cause = error.cause;
        if (!(cause instanceof Error)) {
          return new TraceBackendUnreachable({ cause });
        }
        const http = HTTP_FAILURE.exec(cause.message);
        const cli = CLI_FAILURE.exec(cause.message);
        const detail = http?.[2] ?? cli?.[1] ?? cause.message;
        const badResponse = (status: number, hint: string) =>
          new TraceBackendBadResponse({
            cause,
            status,
            body: detail.replace(/\s+/g, ' ').trim().slice(0, 120),
            hint,
          });
        if (RATE_LIMITED.test(cause.message)) {
          return badResponse(429, RATE_LIMIT_HINT);
        }
        if (UNKNOWN_SERVICE.test(cause.message)) {
          return badResponse(400, UNKNOWN_SERVICE_HINT);
        }
        if (http?.[1] !== undefined) {
          return badResponse(Number(http[1]), HTTP_FAILURE_HINT);
        }
        // `railway api` reports GraphQL errors without a status; the HTTP client's GraphQL errors arrive as 200.
        if (cli !== null) return badResponse(200, HTTP_FAILURE_HINT);
        return new TraceBackendUnreachable({ cause });
      }
      case 'ProviderResponseInvalid':
        return new TraceBackendBadResponse({
          cause: error.cause,
          status: 200,
          body: `${error.operation}: response did not match the expected shape`,
        });
      case 'ProviderToolMissing':
      case 'ProviderNotFound':
        return new TraceBackendUnreachable({ cause: error });
    }
  };

const badRequest = (message: string): TraceBackendBadResponse =>
  new TraceBackendBadResponse({
    cause: new Error(message),
    status: 400,
    body: message,
  });

type RowsRequest<A> = {
  readonly operation: string;
  readonly query: string;
  readonly start: string;
  /** Exclusive, like RailQL's `endDate`. */
  readonly end?: string;
  readonly columns?: ReadonlyArray<string>;
  /** `Number.POSITIVE_INFINITY` reads the whole result. */
  readonly limit: number;
  readonly schema: Schema.Decoder<A>;
  /** Identifies a row: the page cursor is inclusive, so a row can come twice. */
  readonly key: (row: A) => string;
};

const cellsOf = (
  result: RowsData['railqlQuery'],
): ReadonlyArray<Record<string, unknown>> =>
  result.rows.map((row) => {
    const cells: Record<string, unknown> = {};
    result.columns.forEach((column, index) => {
      cells[column.name] = row.values[index];
      cells[`${column.name}_display`] =
        row.display === undefined || row.display === null
          ? null
          : (row.display[index] ?? null);
    });
    return cells;
  });

/** The spans of one trace: what `getTrace` asks for, answered together with the other traces asked for at the same time. */
class SpansOfTrace extends Request.Class<
  { readonly traceId: string },
  ReadonlyArray<SpanRecord>,
  RailwayFailure
> {}

export const makeRailwayTraceBackend = (
  rawClient: RailwayClient,
  environmentId: string,
): TraceBackend => {
  const queryPermits = Semaphore.makeUnsafe(MAX_IN_FLIGHT_QUERIES);
  /** Where each trace listed by a search began; `getTrace` reads from there instead of the whole retention. */
  const knownStarts = new Map<string, number>();
  const client: RailwayClient = {
    query: (operation, document, variables, schema) =>
      queryPermits.withPermits(1)(
        rawClient.query(operation, document, variables, schema),
      ),
  };
  const invalid = (operation: string, cause: unknown) =>
    new ProviderResponseInvalid({ provider: PROVIDER, operation, cause });

  const fetchRows = <A>(
    request: RowsRequest<A>,
  ): Effect.Effect<ReadonlyArray<A>, RailwayFailure> =>
    Effect.gen(function* () {
      if (request.query.length > MAX_QUERY_LENGTH) {
        return yield* badRequest(
          `RailQL query is ${request.query.length} characters, over the ${MAX_QUERY_LENGTH} limit`,
        );
      }
      const document = rowsDocument(request.columns);
      const collected: Array<A> = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      while (collected.length < request.limit) {
        const remaining = request.limit - collected.length;
        const data = yield* client.query(
          request.operation,
          document,
          {
            e: environmentId,
            q: request.query,
            s: request.start,
            en: request.end,
            o: Math.min(MAX_ROWS, remaining + (cursor === undefined ? 0 : 1)),
            c: cursor,
          },
          RowsData,
        );
        const result = data.railqlQuery;
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(request.schema),
        )(cellsOf(result)).pipe(
          Effect.mapError((cause) => invalid(request.operation, cause)),
        );
        let added = 0;
        for (const row of rows) {
          const key = request.key(row);
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push(row);
          added += 1;
        }
        if (!result.hasMore.older) break;
        if (added === 0 || result.cursors.oldest === null) {
          return yield* invalid(
            request.operation,
            new Error(
              'RailQL reported more rows but its cursor did not advance',
            ),
          );
        }
        cursor = result.cursors.oldest;
      }
      return collected.slice(0, request.limit);
    });

  const fetchSeriesLabels = (
    operation: string,
    query: string,
  ): Effect.Effect<ReadonlyArray<string>, RailwayFailure> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const data = yield* client.query(
        operation,
        SERIES_DOCUMENT,
        {
          e: environmentId,
          q: query,
          s: new Date(now - RETENTION_DAYS * MS_PER_DAY).toISOString(),
          st: RETENTION_DAYS * 86_400,
        },
        SeriesData,
      );
      // The series RailQL adds past `top 49` ("other") has no labels.
      return data.railqlQuery.series.flatMap((series) =>
        series.labels.slice(0, 1).map((label) => label.display ?? label.value),
      );
    });

  const searchWindow = (
    query: TraceQuery,
  ): Effect.Effect<
    { readonly start: string; readonly end: string },
    TraceBackendBadResponse
  > => {
    const startMs = Date.parse(query.startTimeMin);
    const endMs = Date.parse(query.startTimeMax);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      return badRequest(
        `cannot read the search window ${query.startTimeMin} to ${query.startTimeMax}`,
      );
    }
    // `Date.parse` floors to the millisecond and `endDate` is exclusive, so the bound's own millisecond needs the +1.
    return Effect.succeed({
      start: new Date(startMs).toISOString(),
      end: new Date(endMs + 1).toISOString(),
    });
  };

  const durationMs = (
    name: string,
    text: string | undefined,
  ): Effect.Effect<number | undefined, TraceBackendBadResponse> => {
    if (text === undefined) return Effect.succeed(undefined);
    const parsed = parseDurationMs(text);
    return parsed === undefined
      ? badRequest(`cannot parse ${name} "${text}"`)
      : Effect.succeed(parsed);
  };

  const filtersOf = (
    query: TraceQuery,
    tags: boolean,
  ): Effect.Effect<SearchFilters, TraceBackendBadResponse> =>
    Effect.gen(function* () {
      const minDurationMs = yield* durationMs('minDuration', query.minDuration);
      const maxDurationMs = yield* durationMs('maxDuration', query.maxDuration);
      return {
        service: query.service,
        operation: query.operation,
        minDurationMs,
        maxDurationMs,
        ...(tags
          ? { attributes: query.attributes, errorsOnly: query.errorsOnly }
          : {}),
      };
    });

  /** The newest `query.limit` traces of the window, as `traces{}` rows. */
  const searchRows = (
    query: TraceQuery,
    tags: boolean,
  ): Effect.Effect<ReadonlyArray<TraceListRow>, RailwayFailure> =>
    Effect.gen(function* () {
      const limit = query.limit ?? DEFAULT_LIMIT;
      if (limit < 1) return [];
      const window = yield* searchWindow(query);
      const filters = yield* filtersOf(query, tags);
      const rows = yield* fetchRows({
        operation: 'railqlTraces',
        query: tracesQuery(filters),
        start: window.start,
        end: window.end,
        limit,
        schema: TraceListRow,
        key: (row) => row.trace_id,
      });
      for (const row of rows) {
        knownStarts.set(row.trace_id, railwayTimestampMs(row.started_at));
      }
      return rows;
    });

  /** The `start` to read the spans of a search's traces from. */
  const spansStartOf = (rows: ReadonlyArray<TraceListRow>) =>
    Effect.map(Clock.currentTimeMillis, (now) =>
      new Date(
        spansReadStartMs(
          Math.min(...rows.map((row) => railwayTimestampMs(row.started_at))),
          now,
        ),
      ).toISOString(),
    );

  /** Per-service span counts and the service names of the traces, from one batched spans query per ~70 ids. */
  const summarize = (
    rows: ReadonlyArray<TraceListRow>,
  ): Effect.Effect<ReadonlyArray<TraceSummary>, RailwayFailure> =>
    Effect.gen(function* () {
      if (rows.length === 0) return [];
      const start = yield* spansStartOf(rows);
      const batches = yield* Effect.forEach(
        spansOfTracesQueries(rows.map((row) => row.trace_id)),
        (batch) =>
          fetchRows({
            operation: 'railqlSpanServices',
            query: batch.query,
            start,
            columns: SPAN_COUNT_COLUMNS,
            limit: Number.POSITIVE_INFINITY,
            schema: SpanServiceRow,
            key: (row) => `${row.trace_id}/${row.span_id}`,
          }),
        { concurrency: BATCH_CONCURRENCY },
      );
      const counts = new Map<string, Map<string, number>>();
      const names = new Map<string, string>();
      for (const row of batches.flat()) {
        const name = serviceNameOf(row.service_display, row.service);
        if (row.service !== null && row.service_display !== null) {
          names.set(row.service, row.service_display);
        }
        const perTrace = counts.get(row.trace_id) ?? new Map<string, number>();
        perTrace.set(name, (perTrace.get(name) ?? 0) + 1);
        counts.set(row.trace_id, perTrace);
      }
      return rows.map((row) =>
        mapTraceSummary(
          row,
          counts.get(row.trace_id) ?? new Map<string, number>(),
          row.root_service === null || row.root_service === ''
            ? undefined
            : serviceNameOf(
                names.get(row.root_service) ?? null,
                row.root_service,
              ),
        ),
      );
    });

  const fetchSpans = (
    operation: string,
    query: string,
    start: string,
  ): Effect.Effect<ReadonlyArray<SpanRecord>, RailwayFailure> =>
    fetchRows({
      operation,
      query,
      start,
      columns: SPAN_COLUMNS,
      limit: Number.POSITIVE_INFINITY,
      schema: SpanRecord,
      key: (row) => `${row.trace_id}/${row.span_id}`,
    });

  const byStart = (left: Span, right: Span): number => {
    const difference =
      BigInt(left.startTimeUnixNano) - BigInt(right.startTimeUnixNano);
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  };

  const searchTracesWith =
    (tags: boolean) =>
    (
      query: TraceQuery,
    ): Effect.Effect<ReadonlyArray<TraceSummary>, BackendFailure> =>
      searchRows(query, tags).pipe(
        Effect.flatMap(summarize),
        Effect.mapError(toBackendError(environmentId)),
      );

  const searchFullTraces = (
    query: TraceQuery,
  ): Effect.Effect<ReadonlyArray<Trace>, BackendFailure> =>
    Effect.gen(function* () {
      const rows = yield* searchRows(query, false);
      if (rows.length === 0) return [];
      const start = yield* spansStartOf(rows);
      const batches = yield* Effect.forEach(
        spansOfTracesQueries(rows.map((row) => row.trace_id)),
        (batch) => fetchSpans('railqlSpans', batch.query, start),
        { concurrency: BATCH_CONCURRENCY },
      );
      const spansByTrace = new Map<string, Array<Span>>();
      for (const record of batches.flat()) {
        const spans = spansByTrace.get(record.trace_id) ?? [];
        spans.push(mapSpan(record));
        spansByTrace.set(record.trace_id, spans);
      }
      return rows.flatMap((row): ReadonlyArray<Trace> => {
        const spans = spansByTrace.get(row.trace_id);
        return spans === undefined
          ? []
          : [{ traceId: row.trace_id, spans: spans.sort(byStart) }];
      });
    }).pipe(Effect.mapError(toBackendError(environmentId)));

  const spansOfTraceResolver = RequestResolver.make<SpansOfTrace>((entries) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const retentionStart = now - RETENTION_DAYS * MS_PER_DAY;
      const waiting = new Map<string, Array<(typeof entries)[number]>>();
      for (const entry of entries) {
        const list = waiting.get(entry.request.traceId) ?? [];
        list.push(entry);
        waiting.set(entry.request.traceId, list);
      }
      // RailQL's rate limit is weighted by the time range a query reads (a 30 day lookback cost ~35 times a 1 hour one when measured), so traces a search found are read from where they began.
      const ids = [...waiting.keys()];
      const located: Array<{ readonly id: string; readonly start: number }> =
        [];
      const unlocated: Array<string> = [];
      for (const id of ids) {
        const start = knownStarts.get(id);
        if (start === undefined) unlocated.push(id);
        else located.push({ id, start });
      }
      const groups: Array<{ ids: ReadonlyArray<string>; start: number }> = [];
      if (located.length > 0) {
        const earliest = Math.min(...located.map((entry) => entry.start));
        groups.push({
          ids: located.map((entry) => entry.id),
          start: spansReadStartMs(earliest, now),
        });
      }
      if (unlocated.length > 0) {
        groups.push({ ids: unlocated, start: retentionStart });
      }
      const batches = groups.flatMap((group) =>
        spansOfTracesQueries(group.ids).map((batch) => ({
          ...batch,
          start: new Date(group.start).toISOString(),
        })),
      );
      yield* Effect.forEach(
        batches,
        (batch) =>
          fetchSpans('railqlTrace', batch.query, batch.start).pipe(
            Effect.exit,
            Effect.flatMap((exit) => {
              const byTrace = new Map<string, Array<SpanRecord>>();
              if (Exit.isSuccess(exit)) {
                for (const record of exit.value) {
                  const records = byTrace.get(record.trace_id) ?? [];
                  records.push(record);
                  byTrace.set(record.trace_id, records);
                }
              }
              return Effect.forEach(batch.traceIds, (id) => {
                const result = Exit.isSuccess(exit)
                  ? Exit.succeed(byTrace.get(id) ?? [])
                  : exit;
                return Effect.forEach(waiting.get(id) ?? [], (entry) =>
                  Request.complete(entry, result),
                );
              });
            }),
          ),
        { concurrency: BATCH_CONCURRENCY, discard: true },
      );
    }),
  );

  const getTrace = (
    traceId: string,
  ): Effect.Effect<Trace, BackendFailure | TraceNotFound> =>
    Effect.gen(function* () {
      const id = traceId.toLowerCase();
      // Not hex would reach the query text, and the zero id is Railway's bucket for spans without context, not a trace.
      if (!/^[0-9a-f]+$/.test(id) || /^0+$/.test(id)) {
        return yield* new TraceNotFound({ traceId });
      }
      const records = yield* Effect.request(
        new SpansOfTrace({ traceId: id }),
        spansOfTraceResolver,
      ).pipe(Effect.mapError(toBackendError(environmentId)));
      const first = records[0];
      if (first === undefined) return yield* new TraceNotFound({ traceId });
      return {
        traceId: first.trace_id,
        spans: records.map(mapSpan).sort(byStart),
      };
    });

  return {
    errorFilter: 'exact',
    listServices: fetchSeriesLabels('railqlServices', SERVICES_QUERY).pipe(
      Effect.mapError(toBackendError(environmentId)),
    ),
    listOperations: (service) =>
      fetchSeriesLabels('railqlOperations', operationsQuery(service)).pipe(
        Effect.mapError(toBackendError(environmentId)),
      ),
    searchTraces: searchTracesWith(true),
    searchFullTraces,
    searchTagged: (query) =>
      searchTracesWith(true)(query).pipe(Effect.map(Option.some)),
    getTrace,
  };
};
