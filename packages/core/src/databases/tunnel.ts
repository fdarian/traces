import * as net from 'node:net';
import { Effect, Option, Schedule } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import {
  LocalPortUnavailableError,
  TunnelExitedError,
  TunnelNotReadyError,
  TunnelSpawnError,
} from './errors.js';

const SSH_HOST = 'ssh.railway.com';
const LOOPBACK = '127.0.0.1';
// Long enough to approve the key in an SSH agent such as 1Password.
const READY_TIMEOUT_SECONDS = 60;

export interface RailwayTunnelOptions {
  readonly serviceInstanceId: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly identityFile: Option.Option<string>;
}

export const sshArgs = (
  options: RailwayTunnelOptions,
): ReadonlyArray<string> => [
  '-N',
  '-o',
  'BatchMode=yes',
  '-o',
  'StrictHostKeyChecking=accept-new',
  '-o',
  'ExitOnForwardFailure=yes',
  '-o',
  'ServerAliveInterval=30',
  '-o',
  'ServerAliveCountMax=3',
  // With `ControlMaster` in the user's ssh config the forward would live in a background master that outlives this process.
  '-o',
  'ControlPath=none',
  ...(Option.isSome(options.identityFile)
    ? ['-i', options.identityFile.value, '-o', 'IdentitiesOnly=yes']
    : []),
  '-L',
  // The remote side must be the literal address: Railway resolves `localhost` outside the container.
  `${LOOPBACK}:${options.localPort}:${LOOPBACK}:${options.remotePort}`,
  `${options.serviceInstanceId}@${SSH_HOST}`,
];

const connects = (port: number) =>
  Effect.callback<void, Error>((resume) => {
    const socket = net.connect({ host: LOOPBACK, port });
    socket.once('connect', () => {
      socket.destroy();
      resume(Effect.void);
    });
    socket.once('error', (error) => resume(Effect.fail(error)));
    return Effect.sync(() => socket.destroy());
  });

const listenOnce = (port: number) =>
  Effect.callback<number, LocalPortUnavailableError>((resume) => {
    const server = net.createServer();
    server.once('error', (cause) =>
      resume(new LocalPortUnavailableError({ port, cause })),
    );
    server.listen({ host: LOOPBACK, port }, () => {
      const address = server.address();
      server.close(() =>
        resume(
          address !== null && typeof address === 'object'
            ? Effect.succeed(address.port)
            : Effect.die(new Error('A TCP server has no port')),
        ),
      );
    });
  });

/** Returns `requested`, or a free port when none is given; fails if it is taken. */
export const reserveLocalPort = (
  requested: Option.Option<number>,
): Effect.Effect<number, LocalPortUnavailableError> => {
  if (Option.isNone(requested)) return listenOnce(0);
  const port = requested.value;
  // macOS lets 127.0.0.1 be bound beside a server listening on all addresses, which
  // would pass for the open tunnel until ssh binds, so also check nothing answers.
  return connects(port).pipe(
    Effect.matchEffect({
      onSuccess: () =>
        new LocalPortUnavailableError({
          port,
          cause: new Error('something is already listening'),
        }),
      onFailure: () => listenOnce(port),
    }),
  );
};

/**
 * Opens the tunnel and runs `use` once the local port accepts. ssh is killed when
 * `use` ends or is interrupted; if ssh exits first, `use` is interrupted and this fails.
 * To just hold the tunnel open, pass a `use` that never ends.
 */
export const withRailwayTunnel = <A, E, R>(
  options: RailwayTunnelOptions,
  use: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const ssh = yield* spawner
        .spawn(
          ChildProcess.make('ssh', sshArgs(options), {
            extendEnv: true,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'inherit',
            // Its own process group: a Ctrl+C meant for the command run through the
            // tunnel (psql cancelling a query) must not reach ssh.
            detached: true,
            forceKillAfter: '2 seconds',
          }),
        )
        .pipe(Effect.mapError((cause) => new TunnelSpawnError({ cause })));
      const exits = (opened: boolean) =>
        ssh.exitCode.pipe(
          Effect.matchEffect({
            onSuccess: (exitCode) =>
              new TunnelExitedError({ exitCode, opened }),
            onFailure: () => new TunnelExitedError({ opened }),
          }),
        );
      // ssh binds the local port only once it is authenticated.
      const ready = connects(options.localPort).pipe(
        Effect.retry(Schedule.spaced('200 millis')),
        // Retried forever, so only the timeout below can end it unsuccessfully.
        Effect.orDie,
        Effect.timeoutOrElse({
          duration: `${READY_TIMEOUT_SECONDS} seconds`,
          orElse: () =>
            new TunnelNotReadyError({ seconds: READY_TIMEOUT_SECONDS }),
        }),
      );
      yield* Effect.raceFirst(ready, exits(false));
      return yield* Effect.raceFirst(use, exits(true));
    }),
  );
