import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ConnectionUrlError,
  localConnectionUrl,
  reserveLocalPort,
  resolveRailwayPostgres,
  withRailwayTunnel,
} from '@traces/core';
import { Console, Effect, Option, Redacted } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { FileSystem } from 'effect/FileSystem';
import { CommandTail } from '#/argv.ts';
import { runChildCommand, unresolvedCommand } from '#/child-command.ts';
import { railwayEnvironmentFor } from '#/config.ts';
import { connectionParts, postgresEnvironment } from '#/database-env.ts';
import { UsageError } from '#/errors.ts';
import { ExitWith, outputMode } from '#/output.ts';
import {
  globalOptions,
  resolveProject,
  resolveRailwayClient,
  selectDatabase,
} from '#/resolve.ts';

const postgresOptions = {
  ...globalOptions,
  name: Argument.String('name').pipe(
    Argument.withDescription(
      'database name from `databases` in the config; optional when there is exactly one',
    ),
    Argument.optional,
  ),
  port: Flag.Int('port').pipe(
    Flag.withDescription('local port, 1-65535 (default: a free one)'),
    Flag.optional,
  ),
  identity: Flag.String('identity').pipe(
    Flag.withDescription(
      'SSH private key to use; a .pub file selects that key from the SSH agent',
    ),
    Flag.optional,
  ),
};

/** The executable and its arguments after `--`; `None` when there is no `--`. */
const requestedCommand = (
  tail: Option.Option<ReadonlyArray<string>>,
  json: boolean,
) =>
  Effect.gen(function* () {
    if (Option.isNone(tail)) return Option.none();
    const command = tail.value[0];
    if (command === undefined) {
      return yield* new UsageError({
        message: 'no command after `--`',
        hint: 'e.g. `traces connect postgres -- psql`; drop the `--` to only hold the tunnel open',
      });
    }
    if (json) {
      return yield* new UsageError({
        message: '--json cannot be used with a command after `--`',
        hint: "stdout is the command's; put its own JSON flag after `--`",
      });
    }
    return Option.some({ command, args: tail.value.slice(1) });
  });

const identityFile = (path: string) =>
  Effect.gen(function* () {
    // A shell leaves the `~` of `--identity=~/key` as it is.
    const expanded = path.startsWith('~/')
      ? join(homedir(), path.slice(2))
      : path;
    const fileSystem = yield* FileSystem;
    const found = yield* fileSystem
      .exists(expanded)
      .pipe(Effect.orElseSucceed(() => false));
    if (!found) {
      return yield* new UsageError({
        message: `--identity: no file at ${path}`,
        hint: 'pass the path of an SSH key, or drop --identity to use your SSH agent and config',
      });
    }
    return expanded;
  });

const postgresCommand = Command.make('postgres', postgresOptions, (args) =>
  Effect.gen(function* () {
    const command = yield* requestedCommand(yield* CommandTail, args.json);
    if (
      Option.isSome(args.port) &&
      (args.port.value < 1 || args.port.value > 65535)
    ) {
      return yield* new UsageError({
        message: '--port must be between 1 and 65535',
        hint: 'drop --port to use any free port',
      });
    }
    const resolved = yield* resolveProject(args);
    const selected = yield* selectDatabase(resolved, args.name);
    const identity = Option.isSome(args.identity)
      ? Option.some(yield* identityFile(args.identity.value))
      : Option.none<string>();
    if (Option.isSome(command) && Bun.which(command.value.command) === null) {
      return yield* unresolvedCommand(command.value.command);
    }
    const localPort = yield* reserveLocalPort(args.port);

    const environment = railwayEnvironmentFor(selected.config, args.env);
    const client = yield* resolveRailwayClient(resolved, 'Railway databases');
    const database = yield* resolveRailwayPostgres(client, {
      project: selected.config.project,
      service: selected.config.service,
      environment,
    });
    const url = Redacted.value(localConnectionUrl(database.url, localPort));
    const malformed = () =>
      new ConnectionUrlError({
        service: selected.config.service,
        environment,
      });
    // Decoded before ssh starts, so a URL that cannot be used never opens a tunnel.
    const prepared = yield* Effect.try({
      try: () => ({
        parts: connectionParts(url),
        environment: postgresEnvironment(url),
      }),
      catch: malformed,
    });
    const tunnel = {
      serviceInstanceId: database.serviceInstanceId,
      localPort,
      remotePort: database.remotePort,
      identityFile: identity,
    };

    if (Option.isSome(command)) {
      const code = yield* withRailwayTunnel(
        tunnel,
        runChildCommand(
          command.value.command,
          command.value.args,
          prepared.environment,
        ),
      );
      if (code !== 0) return yield* new ExitWith({ code });
      return;
    }

    const mode = outputMode(args.json);
    yield* withRailwayTunnel(
      tunnel,
      Effect.gen(function* () {
        yield* Console.log(
          mode === 'json'
            ? JSON.stringify({
                name: selected.name,
                engine: selected.config.engine,
                environment,
                url: url.href,
                host: prepared.parts.host,
                port: prepared.parts.port,
                user: prepared.parts.user,
                database: prepared.parts.database,
              })
            : url.href,
        );
        yield* Console.error(
          `tunnel to ${selected.name} (${environment}) open on 127.0.0.1:${localPort}, Ctrl-C to close…`,
        );
        return yield* Effect.never;
      }),
    );
  }),
).pipe(
  Command.withShortDescription(
    'tunnel to a Railway Postgres as its read-only user',
  ),
  Command.withDescription(
    'Open a tunnel over SSH (ssh.railway.com) to a database from `databases` in the config, always as the user of the READONLY_DATABASE_URL variable on the Railway service. Without `--`, print the local connection URL (password included) on stdout and hold the tunnel until Ctrl-C. With `-- <command> [args...]`, run that command with DATABASE_URL and PG* set, leave stdin, stdout and stderr to it, close the tunnel when it exits and exit with its code. Needs an SSH key registered with Railway (`railway ssh keys add`), whatever `railway.auth` is.',
  ),
  Command.withExamples([
    { command: 'traces connect postgres main' },
    { command: 'traces connect postgres main -- psql' },
    {
      command: 'traces connect postgres -- psql -c "select 1"',
      description: 'the only configured database',
    },
  ]),
);

export const connectCommand = Command.make('connect').pipe(
  Command.withShortDescription('tunnel to a database (postgres)'),
  Command.withDescription('Open a tunnel to a database from the config.'),
  Command.withSubcommands([postgresCommand]),
);
