import { Config, Effect, Layer, Option, Ref, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import type { TraceQuery } from './backend.js';
import { TraceBackend } from './backend.js';
import {
  TraceBackendBadResponse,
  TraceBackendUnauthorized,
  TraceBackendUnreachable,
  TraceNotFound,
} from './errors.js';
import {
  type JaegerLegacySpan,
  type JaegerLegacyTrace,
  JaegerLegacyTracesResultSchema,
  OtelOperationsResultSchema,
  type OtelResourceSpan,
  OtelServicesResultSchema,
  type OtelSpan,
  OtelTraceSummariesResultSchema,
  type OtelTraceSummary,
  OtelTracesResultSchema,
} from './jaeger-schema.js';
import {
  type Span,
  type SpanEvent,
  type SpanResource,
  type SpanStatus,
  type Trace,
  type TraceSummary,
  UNKNOWN_ROOT,
} from './model.js';
import {
  isoToEpochMicrosCeil,
  nanoToIso,
  normalizeAttributes,
  normalizeDurationMs,
  normalizeSpanEvents,
  normalizeStatusCode,
  normalizeTimestamp,
} from './normalize.js';
import { attributePage, scanTraceWindow } from './traces/paging.js';
import { computeTraceSummary, countServices } from './traces/summary.js';

export function buildSearchParams(query: TraceQuery): URLSearchParams {
  const params = new URLSearchParams();
  params.append('query.service_name', query.service);
  if (query.operation !== undefined) {
    params.append('query.operation_name', query.operation);
  }
  params.append('query.start_time_min', query.startTimeMin);
  params.append('query.start_time_max', query.startTimeMax);
  if (query.minDuration !== undefined) {
    params.append('query.duration_min', query.minDuration);
  }
  if (query.maxDuration !== undefined) {
    params.append('query.duration_max', query.maxDuration);
  }
  if (query.limit !== undefined) {
    params.append('query.num_traces', query.limit.toString());
  }
  return params;
}

// Not in buildSearchParams: the v3 gateway ignores `query.attributes`
// (jaeger v2.15.0 sets it to an empty map), so a tag search goes through the
// legacy API, which takes the window in epoch microseconds.
// The window end is rounded up, never down: a page cut inside a millisecond
// resumes at a sub-millisecond bound, and flooring it would skip the unseen
// traces of that millisecond. `pageBackwards` drops the rows re-sent above the cut.
export function buildLegacySearchParams(query: TraceQuery): URLSearchParams {
  const params = new URLSearchParams();
  params.append('service', query.service);
  if (query.operation !== undefined) {
    params.append('operation', query.operation);
  }
  params.append('start', String(Date.parse(query.startTimeMin) * 1000));
  params.append('end', String(isoToEpochMicrosCeil(query.startTimeMax)));
  if (query.minDuration !== undefined) {
    params.append('minDuration', query.minDuration);
  }
  if (query.maxDuration !== undefined) {
    params.append('maxDuration', query.maxDuration);
  }
  if (query.attributes !== undefined) {
    params.append('tags', JSON.stringify(query.attributes));
  }
  if (query.limit !== undefined) {
    params.append('limit', query.limit.toString());
  }
  return params;
}

export function mapResource(
  resource: OtelResourceSpan['resource'],
): SpanResource {
  const attributes = normalizeAttributes(resource?.attributes);
  const serviceNameAttr = attributes.find((a) => a.key === 'service.name');
  const serviceName =
    serviceNameAttr !== undefined ? String(serviceNameAttr.value) : 'unknown';
  return { serviceName, attributes };
}

export function mapSpan(rawSpan: OtelSpan, resource: SpanResource): Span {
  const status: SpanStatus = {
    code: normalizeStatusCode(rawSpan.status?.code),
    message: rawSpan.status?.message,
  };

  const startTimeUnixNano = normalizeTimestamp(rawSpan.startTimeUnixNano);
  const endTimeUnixNano = normalizeTimestamp(rawSpan.endTimeUnixNano);

  const events: ReadonlyArray<SpanEvent> = normalizeSpanEvents(rawSpan.events);

  return {
    traceId: rawSpan.traceId,
    spanId: rawSpan.spanId,
    parentSpanId: rawSpan.parentSpanId,
    name: rawSpan.name,
    kind: String(rawSpan.kind ?? 'internal'),
    startTimeUnixNano,
    endTimeUnixNano,
    durationMs: normalizeDurationMs(startTimeUnixNano, endTimeUnixNano),
    status,
    attributes: normalizeAttributes(rawSpan.attributes),
    events,
    resource,
  };
}

export function mapTrace(
  resourceSpans: ReadonlyArray<OtelResourceSpan>,
): Trace {
  const spans: Array<Span> = [];
  let traceId = '';
  for (const resourceSpan of resourceSpans) {
    const resource = mapResource(resourceSpan.resource);
    for (const scopeSpan of resourceSpan.scopeSpans) {
      for (const rawSpan of scopeSpan.spans) {
        if (traceId === '') {
          traceId = rawSpan.traceId;
        }
        spans.push(mapSpan(rawSpan, resource));
      }
    }
  }
  return { traceId, spans };
}

export function mapTraceSummary(raw: OtelTraceSummary): TraceSummary {
  const startTimeUnixNano = normalizeTimestamp(raw.minStartTimeUnixNano);
  const endTimeUnixNano = normalizeTimestamp(raw.maxEndTimeUnixNano);
  const durationMs = normalizeDurationMs(startTimeUnixNano, endTimeUnixNano);

  return {
    traceId: raw.traceId,
    rootService: raw.rootServiceName ?? UNKNOWN_ROOT,
    rootOperation: raw.rootOperationName ?? UNKNOWN_ROOT,
    spanCount: raw.spanCount ?? 0,
    // proto3 JSON omits zero fields, so a trace without errors has no errorSpanCount key.
    errorSpanCount: raw.errorSpanCount ?? 0,
    services: (raw.services ?? []).map((s) => ({
      name: s.name,
      spanCount: s.spanCount,
    })),
    startTimeUnixNano,
    durationMs,
  };
}

// Jaeger sets `error=true` on error spans; OTel ingestion also keeps the
// status as `otel.status_code`.
const isLegacyErrorSpan = (span: JaegerLegacySpan): boolean =>
  (span.tags ?? []).some(
    (tag) =>
      (tag.key === 'error' && (tag.value === true || tag.value === 'true')) ||
      (tag.key === 'otel.status_code' && tag.value === 'ERROR'),
  );

export function mapLegacyTrace(trace: JaegerLegacyTrace): TraceSummary {
  const serviceOf = (span: JaegerLegacySpan) => {
    const process = trace.processes[span.processID];
    if (process === undefined) {
      throw new Error(
        `legacy trace ${trace.traceID}: span ${span.spanID} references unknown process ${span.processID}`,
      );
    }
    return process.serviceName;
  };
  const root = trace.spans.find((span) => (span.references ?? []).length === 0);

  let errorSpanCount = 0;
  let minStartMicros = Number.POSITIVE_INFINITY;
  let maxEndMicros = Number.NEGATIVE_INFINITY;
  for (const span of trace.spans) {
    if (isLegacyErrorSpan(span)) errorSpanCount += 1;
    minStartMicros = Math.min(minStartMicros, span.startTime);
    maxEndMicros = Math.max(maxEndMicros, span.startTime + span.duration);
  }

  return {
    traceId: trace.traceID,
    rootService: root !== undefined ? serviceOf(root) : UNKNOWN_ROOT,
    rootOperation: root !== undefined ? root.operationName : UNKNOWN_ROOT,
    spanCount: trace.spans.length,
    errorSpanCount,
    services: countServices(trace.spans.map(serviceOf)),
    startTimeUnixNano: (BigInt(minStartMicros) * 1000n).toString(),
    durationMs: Math.floor((maxEndMicros - minStartMicros) / 1000),
  };
}

export interface JaegerResponse {
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
}

const BODY_SNIPPET_LENGTH = 120;

export const bodySnippet = (body: string): string =>
  body.replace(/\s+/g, ' ').trim().slice(0, BODY_SNIPPET_LENGTH);

/** Never takes the request: the error must not carry request headers. */
export const badResponse = (
  response: JaegerResponse,
  cause: unknown,
): TraceBackendBadResponse =>
  new TraceBackendBadResponse({
    cause,
    status: response.status,
    contentType: response.contentType,
    body: bodySnippet(response.body),
  });

export function parseJson(
  response: JaegerResponse,
): Effect.Effect<unknown, TraceBackendBadResponse, never> {
  return Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
    response.body,
  ).pipe(Effect.mapError((cause) => badResponse(response, cause)));
}

export function validate<A>(
  schema: Schema.Decoder<A>,
  data: unknown,
  response: JaegerResponse,
): Effect.Effect<A, TraceBackendBadResponse, never> {
  return Schema.decodeUnknownEffect(schema)(data).pipe(
    Effect.mapError((cause) => badResponse(response, cause)),
  );
}

export interface JaegerBackendOptions {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

// URL(path, base) would drop the base's path prefix (e.g. a reverse proxy
// mounted at /~/jaeger), so the path is appended to it manually.
export function joinUrl(base: URL, path: string): URL {
  const url = new URL(base);
  url.pathname = `${base.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  url.search = '';
  url.hash = '';
  return url;
}

/** Traces one `/api/v3/traces` fetch reads per round when `searchTraces` pages the window to match attributes on the client. */
const ATTRIBUTE_SEARCH_BATCH = 100;
/** Traces that `searchTraces` reads that way before it stops with the matches found so far. */
const ATTRIBUTE_SEARCH_CAP = 1000;

function makeBackend(
  client: HttpClient.HttpClient,
  baseURL: URL,
  headers: Readonly<Record<string, string>>,
  summariesAvailable: Ref.Ref<boolean>,
  legacyAvailable: Ref.Ref<boolean>,
): TraceBackend {
  const makeRequest = (
    path: string,
    params?: URLSearchParams,
  ): Effect.Effect<
    JaegerResponse,
    TraceBackendUnreachable | TraceBackendUnauthorized,
    never
  > => {
    const url = joinUrl(baseURL, path);
    if (params !== undefined) {
      url.search = params.toString();
    }
    return client.get(url.toString(), { headers }).pipe(
      Effect.mapError(
        (cause) =>
          new TraceBackendUnreachable({
            cause,
          }),
      ),
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.mapError(
            (cause) =>
              new TraceBackendUnreachable({
                cause,
              }),
          ),
          Effect.flatMap((body) =>
            response.status === 401 || response.status === 403
              ? Effect.fail(
                  new TraceBackendUnauthorized({
                    status: response.status,
                    url: url.toString(),
                  }),
                )
              : Effect.succeed({
                  status: response.status,
                  contentType: response.headers['content-type'],
                  body,
                }),
          ),
        ),
      ),
    );
  };

  const listServices = Effect.gen(function* () {
    const response = yield* makeRequest('/api/v3/services');
    const parsed = yield* parseJson(response);
    const validated = yield* validate(
      OtelServicesResultSchema,
      parsed,
      response,
    );
    return validated.services;
  });

  const listOperations = (
    service: string,
  ): Effect.Effect<
    ReadonlyArray<string>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const params = new URLSearchParams();
      params.append('service', service);
      const response = yield* makeRequest('/api/v3/operations', params);
      const parsed = yield* parseJson(response);
      const validated = yield* validate(
        OtelOperationsResultSchema,
        parsed,
        response,
      );
      return validated.operations.map((op) => op.name);
    });
  };

  const getTrace = (
    traceId: string,
  ): Effect.Effect<
    Trace,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceNotFound
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const response = yield* makeRequest(
        `/api/v3/traces/${encodeURIComponent(traceId)}`,
      );
      if (response.status === 404 || response.status === 400) {
        return yield* Effect.fail(new TraceNotFound({ traceId }));
      }
      const parsed = yield* parseJson(response);
      const validated = yield* validate(
        OtelTracesResultSchema,
        parsed,
        response,
      );
      const resourceSpans = validated.result?.resourceSpans ?? [];
      if (resourceSpans.length === 0) {
        return yield* Effect.fail(new TraceNotFound({ traceId }));
      }
      return mapTrace(resourceSpans);
    });
  };

  const searchTracesViaSummaries = (
    query: TraceQuery,
  ): Effect.Effect<
    ReadonlyArray<TraceSummary>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const params = buildSearchParams(query);
      const response = yield* makeRequest('/api/v3/trace-summaries', params);
      if (response.status < 200 || response.status >= 300) {
        // Jaeger's error bodies decode as an empty summaries result, so a non-2xx must fail here
        return yield* badResponse(
          response,
          new Error(`trace-summaries returned HTTP ${response.status}`),
        );
      }
      const parsed = yield* parseJson(response);
      const validated = yield* validate(
        OtelTraceSummariesResultSchema,
        parsed,
        response,
      );
      const summaries = validated.summaries ?? [];
      return summaries.map(mapTraceSummary);
    });
  };

  /** One `/api/v3/traces` batch: the newest `query.limit` traces of the window with their spans. The gateway ignores attributes, so `query.attributes` and `errorsOnly` do nothing here. */
  const searchFullTraces = (
    query: TraceQuery,
  ): Effect.Effect<
    ReadonlyArray<Trace>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const params = buildSearchParams(query);
      const response = yield* makeRequest('/api/v3/traces', params);
      if (response.status < 200 || response.status >= 300) {
        // Jaeger's error bodies decode as an empty result, so a non-2xx must fail here
        return yield* badResponse(
          response,
          new Error(`traces returned HTTP ${response.status}`),
        );
      }
      const parsed = yield* parseJson(response);
      const validated = yield* validate(
        OtelTracesResultSchema,
        parsed,
        response,
      );
      const resourceSpans = validated.result?.resourceSpans ?? [];

      const traceMap: Map<string, Array<OtelResourceSpan>> = new Map();
      for (const resourceSpan of resourceSpans) {
        for (const scopeSpan of resourceSpan.scopeSpans) {
          for (const span of scopeSpan.spans) {
            const existing = traceMap.get(span.traceId);
            if (existing === undefined) {
              traceMap.set(span.traceId, [resourceSpan]);
            } else {
              if (!existing.includes(resourceSpan)) {
                existing.push(resourceSpan);
              }
            }
          }
        }
      }

      return Array.from(traceMap.values()).map(mapTrace);
    });
  };

  const searchTracesViaFullTraces = (
    query: TraceQuery,
  ): Effect.Effect<
    ReadonlyArray<TraceSummary>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > =>
    searchFullTraces(query).pipe(
      Effect.map((traces) => traces.map(computeTraceSummary)),
    );

  /** None when the host does not serve the legacy API (404 or 405). */
  const searchTracesViaLegacy = (
    query: TraceQuery,
  ): Effect.Effect<
    Option.Option<ReadonlyArray<TraceSummary>>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const response = yield* makeRequest(
        '/api/traces',
        buildLegacySearchParams(query),
      );
      if (response.status === 404 || response.status === 405) {
        return Option.none();
      }
      if (response.status !== 200) {
        return yield* Effect.fail(
          badResponse(
            response,
            new Error(`legacy trace search answered ${response.status}`),
          ),
        );
      }
      const parsed = yield* parseJson(response);
      const validated = yield* validate(
        JaegerLegacyTracesResultSchema,
        parsed,
        response,
      );
      return yield* Effect.try({
        try: () => Option.some(validated.data.map(mapLegacyTrace)),
        catch: (cause) => badResponse(response, cause),
      });
    });
  };

  /** Tag search through the legacy API; the legacy API is probed once and a 404 or 405 is remembered. */
  const searchTagged = (
    query: TraceQuery,
  ): Effect.Effect<
    Option.Option<ReadonlyArray<TraceSummary>>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(legacyAvailable))) return Option.none();
      const legacy = yield* searchTracesViaLegacy({
        ...query,
        attributes: {
          ...query.attributes,
          ...(query.errorsOnly === true ? { error: 'true' } : {}),
        },
      });
      if (Option.isNone(legacy)) yield* Ref.set(legacyAvailable, false);
      return legacy;
    });

  const searchTraces = (
    query: TraceQuery,
  ): Effect.Effect<
    ReadonlyArray<TraceSummary>,
    | TraceBackendUnreachable
    | TraceBackendBadResponse
    | TraceBackendUnauthorized,
    never
  > => {
    return Effect.gen(function* () {
      const attributes = query.attributes;
      if (attributes !== undefined || query.errorsOnly === true) {
        const tagged = yield* searchTagged(query);
        if (Option.isSome(tagged)) return tagged.value;
      }
      if (attributes !== undefined) {
        // No legacy API: page the window and match on the client. Callers that
        // want to know the scan was cut short page it themselves (`attributePage`).
        const scan = yield* scanTraceWindow(
          {
            limit: query.limit ?? ATTRIBUTE_SEARCH_CAP,
            scanCap: ATTRIBUTE_SEARCH_CAP,
            pageSize: ATTRIBUTE_SEARCH_BATCH,
            fetchPage: attributePage({
              backend: { searchTagged, searchFullTraces },
              query,
              attributes,
              windowEnd: query.startTimeMax,
              requireError: false,
            }),
          },
          'client',
        );
        return [...scan.matches].reverse();
      }
      const available = yield* Ref.get(summariesAvailable);
      if (!available) {
        return yield* searchTracesViaFullTraces(query);
      }

      const result = yield* searchTracesViaSummaries(query).pipe(
        Effect.catchTag('TraceBackendBadResponse', (error) =>
          Effect.gen(function* () {
            if (error.status !== 404) {
              return yield* error;
            }
            yield* Ref.set(summariesAvailable, false);
            return yield* searchTracesViaFullTraces(query);
          }),
        ),
      );

      return result;
    });
  };

  return {
    errorFilter: 'unreliable',
    listServices,
    listOperations,
    searchTraces,
    searchTagged,
    searchFullTraces,
    getTrace,
  };
}

export const makeJaegerBackend = (
  options: JaegerBackendOptions,
): Effect.Effect<TraceBackend, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const summariesAvailable = yield* Ref.make(true);
    const legacyAvailable = yield* Ref.make(true);
    return makeBackend(
      client,
      new URL(options.url),
      options.headers,
      summariesAvailable,
      legacyAvailable,
    );
  });

export const JaegerBackendLayer = Layer.effect(
  TraceBackend,
  Effect.gen(function* () {
    const jaegerUrl = yield* Config.String('JAEGER_URL').pipe(
      Config.withDefault('http://localhost:16686'),
    );
    return yield* makeJaegerBackend({ url: jaegerUrl, headers: {} });
  }),
);
