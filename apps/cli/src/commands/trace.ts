import {
  type StitchedTrace,
  type StitchFailure,
  type StitchOutcome,
  stitchResult,
  stitchTrace,
  toSpanRows,
} from '@traces/core';
import { Console, Effect, type Option } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { traceSources } from '#/config.ts';
import { UsageError } from '#/errors.ts';
import { formatSpanTree, outputMode, renderError } from '#/output.ts';
import {
  buildTraceBackend,
  globalOptions,
  noTracingConfig,
  type ResolvedProject,
  resolveProject,
  shareRailwayClient,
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

type BuildFailure = Effect.Error<ReturnType<typeof buildTraceBackend>>;

type SourceFailure = StitchFailure | BuildFailure;

const failureLabel = (error: SourceFailure): string => {
  switch (error._tag) {
    case 'TraceBackendUnreachable':
      return 'unreachable';
    case 'TraceBackendBadResponse':
      return 'bad response';
    case 'TraceBackendUnauthorized':
      return 'unauthorized';
    default:
      // The backend was never built (a header secret that cannot resolve), so nothing was asked.
      return 'unavailable';
  }
};

const outcomeLine = (outcome: StitchOutcome<SourceFailure>): string => {
  switch (outcome._tag) {
    case 'found':
      return `${outcome.source}: ${outcome.spanCount} ${outcome.spanCount === 1 ? 'span' : 'spans'}`;
    case 'notFound':
      return `${outcome.source}: not found`;
    case 'failed':
      return `${outcome.source}: ${failureLabel(outcome.error)}`;
  }
};

/** Asks every source that could be built; one whose backend cannot be built is a failed outcome like one that cannot be reached. */
const stitchSources = (
  resolved: ResolvedProject,
  selected: ReadonlyArray<string>,
  traceId: string,
  env: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const railwayClient = yield* shareRailwayClient(resolved);
    // Built one after another: building may read the keychain.
    const built = yield* Effect.forEach(selected, (name) =>
      buildTraceBackend(resolved, name, env, railwayClient).pipe(
        Effect.map((backend) => ({ name, backend })),
        Effect.result,
        Effect.map((result) => ({ name, result })),
      ),
    );
    const stitched = yield* stitchTrace(
      built.flatMap((entry) =>
        entry.result._tag === 'Success' ? [entry.result.success] : [],
      ),
      traceId,
    );
    const outcomes: Array<StitchOutcome<SourceFailure>> = [
      ...stitched.outcomes,
    ];
    for (const entry of built) {
      if (entry.result._tag === 'Failure') {
        outcomes.push({
          _tag: 'failed',
          source: entry.name,
          error: entry.result.failure,
        });
      }
    }
    outcomes.sort(
      (a, b) => selected.indexOf(a.source) - selected.indexOf(b.source),
    );
    return {
      trace: stitched.trace,
      outcomes,
    } satisfies StitchedTrace<SourceFailure>;
  });

const errorLine = (source: string, error: SourceFailure): string => {
  const rendered = renderError(error);
  return rendered.hint === undefined
    ? `error: ${source}: ${rendered.message}`
    : `error: ${source}: ${rendered.message}\nhint: ${rendered.hint}`;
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
    const stitched = yield* stitchSources(
      resolved,
      selected,
      args.traceId,
      args.env,
    );
    const result = yield* stitchResult(stitched, args.traceId).pipe(
      Effect.result,
    );

    // A single source has nothing to compare, so its output stays what it was before sources existed.
    if (declared.length > 1) {
      for (const outcome of stitched.outcomes) {
        yield* Console.error(outcomeLine(outcome));
      }
      for (const outcome of stitched.outcomes) {
        // The error the command fails with is printed once, by the caller of the command.
        if (outcome._tag !== 'failed') continue;
        if (result._tag === 'Failure' && outcome.error === result.failure) {
          continue;
        }
        yield* Console.error(errorLine(outcome.source, outcome.error));
      }
    }
    if (result._tag === 'Failure') return yield* Effect.fail(result.failure);
    const rows = toSpanRows(result.success);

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
    'Fetch every span of one trace from every trace source of the project (narrow with `--source`) and merge them into one tree, ordered depth first. No service is needed. When the project has more than one source, stderr says what each contributed; spans from the sources that answered are shown even when another failed, and the command fails only when none returned spans: every source missing, or one errored (the per-source lines still print).',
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
