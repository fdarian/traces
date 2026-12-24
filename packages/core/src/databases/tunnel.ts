import * as net from 'node:net';
import { Deferred, Effect, Option, Stream } from 'effect';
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
const READY_LINE = 'traces-tunnel-ready';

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
  // `ForkAfterAuthentication yes` there would do the same; it is not overridden because
  // OpenSSH before 8.7 rejects the option, and it is rarely set.
  '-o',
  'ControlPath=none',
  // ssh runs this only after it has bound the forward, so unlike a connect to the
  // port it can't be answered by some other process that took the port first.
  '-o',
  'PermitLocalCommand=yes',
  '-o',
  `LocalCommand=echo ${READY_LINE}`,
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
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return new LocalPortUnavailableError({
      port,
      cause: new Error('a port is a number from 1 to 65535'),
    });
  }
  // macOS lets 127.0.0.1 be bound beside a server listening on all addresses,
  // so a successful bind alone does not mean the port is unused.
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

// A closed terminal and Ctrl+\\. Left alone, either kills this process and nothing else.
const ENDING_SIGNALS = ['SIGHUP', 'SIGQUIT'] as const;

/**
 * ssh is in its own process group, so a signal that ends us must end it through us.
 * Listens until the scope closes: zsh sends SIGHUP twice, and the second would
 * kill this process before ssh if the first had removed the listener. This also
 * overrides `nohup`.
 */
const onEndingSignal = Effect.gen(function* () {
  const received = yield* Deferred.make<never>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const listener = () => {
        Deferred.doneUnsafe(received, Effect.interrupt);
      };
      for (const signal of ENDING_SIGNALS) process.on(signal, listener);
      return listener;
    }),
    (listener) =>
      Effect.sync(() => {
        for (const signal of ENDING_SIGNALS) process.off(signal, listener);
      }),
  );
  return Deferred.await(received);
});

/**
 * Opens the tunnel and runs `use` once ssh is forwarding the local port. ssh is killed when
 * `use` ends or is interrupted, or on SIGHUP or SIGQUIT; if ssh exits first, `use` is interrupted and
 * this fails. To just hold the tunnel open, pass a `use` that never ends.
 */
export const withRailwayTunnel = <A, E, R>(
  options: RailwayTunnelOptions,
  use: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      // Before ssh, so that the listener outlives it when the scope closes.
      const signalled = yield* onEndingSignal;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const ssh = yield* spawner
        .spawn(
          ChildProcess.make('ssh', sshArgs(options), {
            extendEnv: true,
            stdin: 'ignore',
            // Carries only the ready line: `-N` runs nothing on the remote side.
            stdout: 'pipe',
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
      const ready = ssh.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        // The shell that runs `LocalCommand` may print startup text on the same line.
        Stream.filter((line) => line.endsWith(READY_LINE)),
        Stream.runHead,
        Effect.orDie,
        // Closed without the line: ssh is exiting, which `exits` reports.
        Effect.flatMap((line) =>
          Option.isSome(line) ? Effect.void : Effect.never,
        ),
        Effect.timeoutOrElse({
          duration: `${READY_TIMEOUT_SECONDS} seconds`,
          orElse: () =>
            new TunnelNotReadyError({ seconds: READY_TIMEOUT_SECONDS }),
        }),
      );
      const session = Effect.raceFirst(ready, exits(false)).pipe(
        Effect.andThen(Effect.raceFirst(use, exits(true))),
      );
      return yield* Effect.raceFirst(session, signalled);
    }),
  );
