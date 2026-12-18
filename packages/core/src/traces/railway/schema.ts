import { Schema } from 'effect';

/** UTC text such as `2026-12-18 09:07:05.218`. */
export const railwayTimestampMs = (text: string): number =>
  Date.parse(`${text.replace(' ', 'T')}Z`);

/** `Date.parse` is NaN on a bad value and `BigInt(NaN)` throws, so the row is rejected at decode time instead. */
const RailwayTimestamp = Schema.String.check(
  Schema.makeFilter(
    (text) =>
      !Number.isNaN(railwayTimestampMs(text)) ||
      'expected a UTC timestamp like 2026-12-18 09:07:05.218',
  ),
);

const Cells = Schema.Array(Schema.Unknown);

export const RowsData = Schema.Struct({
  railqlQuery: Schema.Struct({
    columns: Schema.Array(Schema.Struct({ name: Schema.String })),
    rows: Schema.Array(
      Schema.Struct({
        values: Cells,
        display: Schema.optional(
          Schema.NullOr(Schema.Array(Schema.NullOr(Schema.String))),
        ),
      }),
    ),
    cursors: Schema.Struct({ oldest: Schema.NullOr(Schema.String) }),
    hasMore: Schema.Struct({ older: Schema.Boolean }),
  }),
});
export type RowsData = typeof RowsData.Type;

export const SeriesData = Schema.Struct({
  railqlQuery: Schema.Struct({
    series: Schema.Array(
      Schema.Struct({
        labels: Schema.Array(
          Schema.Struct({
            key: Schema.String,
            value: Schema.String,
            display: Schema.NullOr(Schema.String),
          }),
        ),
      }),
    ),
  }),
});
export type SeriesData = typeof SeriesData.Type;

/** A `traces{}` row under its default columns. */
export const TraceListRow = Schema.Struct({
  trace_id: Schema.String,
  root_service: Schema.NullOr(Schema.String),
  root_name: Schema.NullOr(Schema.String),
  started_at: RailwayTimestamp,
  duration: Schema.Finite,
  span_count: Schema.Number,
  error_count: Schema.Number,
});
export type TraceListRow = typeof TraceListRow.Type;

/** A `spans{}` row naming only the columns the per-service count needs. */
export const SpanServiceRow = Schema.Struct({
  trace_id: Schema.String,
  span_id: Schema.String,
  service: Schema.NullOr(Schema.String),
  service_display: Schema.NullOr(Schema.String),
});
export type SpanServiceRow = typeof SpanServiceRow.Type;

const FlatMap = Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown));

export const SpanRecord = Schema.Struct({
  trace_id: Schema.String,
  span_id: Schema.String,
  parent_span_id: Schema.NullOr(Schema.String),
  service: Schema.NullOr(Schema.String),
  service_display: Schema.NullOr(Schema.String),
  name: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  status_message: Schema.NullOr(Schema.String),
  timestamp: RailwayTimestamp,
  duration: Schema.Finite,
  span_attributes: FlatMap,
  resource_attributes: FlatMap,
  events: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        timestamp: RailwayTimestamp,
        name: Schema.String,
        attributes: FlatMap,
      }),
    ),
  ),
});
export type SpanRecord = typeof SpanRecord.Type;
