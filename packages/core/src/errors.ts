import { Schema } from 'effect';

export class TraceBackendUnreachable extends Schema.TaggedError<TraceBackendUnreachable>()(
  'TraceBackendUnreachable',
  {
    cause: Schema.Defect(),
  },
) {}

export class TraceBackendBadResponse extends Schema.TaggedError<TraceBackendBadResponse>()(
  'TraceBackendBadResponse',
  {
    cause: Schema.Defect(),
    status: Schema.Number,
    contentType: Schema.optional(Schema.String),
    /** The first characters of the body, whitespace-collapsed (see `bodySnippet`). */
    body: Schema.String,
    /** What to check for a backend whose failure has a known cause; the generic hint applies when unset. */
    hint: Schema.optional(Schema.String),
  },
) {}

export class TraceNotFound extends Schema.TaggedError<TraceNotFound>()(
  'TraceNotFound',
  {
    traceId: Schema.String,
  },
) {}

export class TraceBackendUnauthorized extends Schema.TaggedError<TraceBackendUnauthorized>()(
  'TraceBackendUnauthorized',
  {
    status: Schema.Number,
    url: Schema.String,
    /** What to check for a backend whose rejection has a known cause; the generic hint applies when unset. */
    hint: Schema.optional(Schema.String),
  },
) {}
