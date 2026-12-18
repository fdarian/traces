import {
  type StitchFailure,
  type StitchOutcome,
  stitchTrace,
  toSpanRows,
} from '@traces/core';
import { Console, Effect } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { traceSources } from '#/config.ts';
import { UsageError } from '#/errors.ts';
import { formatSpanTree, outputMode, renderError } from '#/output.ts';
import {
  buildTraceBackend,
  globalOptions,
  noTracingConfig,
  resolveProject,
  traceSourceConfig,
} from '#/resolve.ts';

const TRACE_ID = /^[0-9a-f]{16}(?:[0-9a-f]{16})?$/i;

export const traceOptions = {
  ...globalOptions,
  traceId: Argument.String('traceId').pipe(
    Argument.withDescription(
      'full 32-hex trace id (16-hex legacy ids work); the traceId of a `traces logs --json` record',
    ),
  ),
  source: Flag.String('source').pipe(
    Flag.withDescription(
      'only ask this trace source; repeatable (default: every source of the project)',
    ),
    Flag.atLeast(0),
  ),
};

const failureLabel = (error: StitchFailure): string => {
  switch (error._tag) {
    case 'TraceBackendUnreachable':
      return 'unreachable';
    case 'TraceBackendBadResponse':
      return 'bad response';
    case 'TraceBackendUnauthorized':
      return 'unauthorized';
  }
};

const outcomeLine = (outcome: StitchOutcome): string => {
  switch (outcome._tag) {
    case 'found':
      return `${outcome.source}: ${outcome.spanCount} ${outcome.spanCount === 1 ? 'span' : 'spans'}`;
    case 'notFound':
      return `${outcome.source}: not found`;
    case 'failed':
      return `${outcome.source}: ${failureLabel(outcome.error)}`;
  }
};

export const traceCommand = Command.make('trace', traceOptions, (args) =>
  Effect.gen(function* () {
    if (!TRACE_ID.test(args.traceId)) {
      return yield* new UsageError({
        message: `"${args.traceId}" is not a trace id`,
        hint: 'pass the full 32-hex traceId (16-hex for legacy ids); `traces logs <service> --json` shows it as the top-level traceId, and `trace=` shows only 8 characters on a terminal, which is too short; piped output prints the full id',
      });
    }
    const resolved = yield* resolveProject(args);
    if (resolved.project.tracing === undefined) {
      return yield* noTracingConfig(resolved);
    }
    const declared = Object.keys(traceSources(resolved.project.tracing));
    for (const name of args.source) {
      yield* traceSourceConfig(resolved, name);
    }
    const selected =
      args.source.length === 0
        ? declared
        : declared.filter((name) => args.source.includes(name));
    const sources = yield* Effect.forEach(selected, (name) =>
      buildTraceBackend(resolved, name).pipe(
        Effect.map((backend) => ({ name, backend })),
      ),
    );
    const stitched = yield* stitchTrace(sources, args.traceId);
    const rows = toSpanRows(stitched.trace);

    // A single source has nothing to compare, so its output stays what it was before sources existed.
    if (declared.length > 1) {
      for (const outcome of stitched.outcomes) {
        yield* Console.error(outcomeLine(outcome));
      }
      for (const outcome of stitched.outcomes) {
        if (outcome._tag !== 'failed') continue;
        const rendered = renderError(outcome.error);
        yield* Console.error(
          rendered.hint === undefined
            ? `error: ${outcome.source}: ${rendered.message}`
            : `error: ${outcome.source}: ${rendered.message}\nhint: ${rendered.hint}`,
        );
      }
    }

    if (outputMode(args.json) === 'json') {
      for (const row of rows) {
        yield* Console.log(JSON.stringify(row));
      }
      return;
    }
    for (const line of formatSpanTree(rows)) {
      yield* Console.log(line);
    }
  }),
).pipe(
  Command.withShortDescription(
    'show one trace as a span tree from a trace source',
  ),
  Command.withDescription(
    'Fetch every span of one trace from every trace source of the project (narrow with `--source`) and merge them into one tree, ordered depth first. No service is needed. When the project has more than one source, stderr says what each contributed; spans from the sources that answered are shown even when another failed, and the command fails only when none returned spans and one errored.',
  ),
  Command.withExamples([
    { command: 'traces trace a042d0ba5f0e4b9c8d7e6f5a4b3c2d1e' },
    {
      command: 'traces trace a042d0ba5f0e4b9c8d7e6f5a4b3c2d1e --source main',
      description: 'ask one trace source only',
    },
    {
      command:
        'traces trace a042d0ba5f0e4b9c8d7e6f5a4b3c2d1e --json | jq \'select(.status == "error")\'',
    },
  ]),
);
