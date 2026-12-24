import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BunServices } from '@effect/platform-bun';
import { Cause, Effect, Exit, Fiber, Option } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { sshArgs } from '#/databases/tunnel.js';
import {
  reserveLocalPort,
  TunnelExitedError,
  withRailwayTunnel,
} from '#/index.js';

/** Listens where `-L` says, then runs `LocalCommand`'s echo, like an ssh that authenticated. */
const FORWARDING_SSH = `
const args = process.argv.slice(2);
const forward = args[args.indexOf('-L') + 1].split(':');
process.on('SIGUSR2', () => process.exit(255));
await Bun.write(import.meta.dir + '/pid', String(process.pid));
Bun.listen({ hostname: forward[0], port: Number(forward[1]), socket: { data() {} } });
const local = args.find((arg) => arg.startsWith('LocalCommand=echo '));
// Behind shell startup text that ends without a newline.
console.log('motd' + local.slice('LocalCommand=echo '.length));
`;

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'fake-ssh-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true });
});

const sshPid = () => Number(readFileSync(join(directory, 'pid'), 'utf8'));

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Swaps the executable at the spawner, not through PATH: Bun ignores PATH
 * changes made after startup, so the test would reach the real ssh.
 */
const withFakeSsh = <A, E>(
  source: string,
  program: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
) =>
  Effect.gen(function* () {
    const script = join(directory, 'ssh.ts');
    yield* Effect.promise(() => writeFile(script, source));
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fake = ChildProcessSpawner.make((command) => {
      if (command._tag !== 'StandardCommand' || command.command !== 'ssh') {
        return Effect.die(new Error('Expected a plain ssh command'));
      }
      return real.spawn(
        ChildProcess.make(
          process.execPath,
          [script, ...command.args],
          command.options,
        ),
      );
    });
    return yield* program.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake),
    );
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise);

const optionsFor = (localPort: number) => ({
  serviceInstanceId: 'instance-id',
  localPort,
  remotePort: 5432,
  identityFile: Option.none<string>(),
});

const freePort = reserveLocalPort(Option.none());

const listen = (host: string) =>
  new Promise<{ server: net.Server; port: number }>((resolve) => {
    const server = net.createServer();
    server.listen({ host, port: 0 }, () => {
      const address = server.address() as net.AddressInfo;
      resolve({ server, port: address.port });
    });
  });

describe('sshArgs', () => {
  test('forwards loopback to loopback as the service instance', () => {
    const args = sshArgs(optionsFor(5433));
    expect(args.slice(-3)).toEqual([
      '-L',
      '127.0.0.1:5433:127.0.0.1:5432',
      'instance-id@ssh.railway.com',
    ]);
    expect(args.join(' ')).toContain('-o ControlPath=none');
    expect(args).not.toContain('-i');
  });

  test('an identity file is the only key offered', () => {
    const args = sshArgs({
      ...optionsFor(5433),
      identityFile: Option.some('/k.pub'),
    });
    expect(args.join(' ')).toContain('-i /k.pub -o IdentitiesOnly=yes');
  });
});

describe('reserveLocalPort', () => {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    test(`fails when a server listens on ${host}`, async () => {
      const taken = await listen(host);
      const error = await Effect.runPromise(
        Effect.flip(reserveLocalPort(Option.some(taken.port))),
      );
      taken.server.close();
      expect(error._tag).toBe('LocalPortUnavailableError');
    });
  }

  for (const port of [0, 99999, 1.5]) {
    test(`fails on the port ${port}`, async () => {
      const error = await Effect.runPromise(
        Effect.flip(reserveLocalPort(Option.some(port))),
      );
      expect(error._tag).toBe('LocalPortUnavailableError');
    });
  }

  test('returns a free port, or the requested one', async () => {
    const port = await Effect.runPromise(freePort);
    expect(port).toBeGreaterThan(0);
    expect(await Effect.runPromise(reserveLocalPort(Option.some(port)))).toBe(
      port,
    );
  });
});

describe('withRailwayTunnel', () => {
  test('runs use once the port accepts, then kills ssh', async () => {
    const result = await withFakeSsh(
      FORWARDING_SSH,
      Effect.gen(function* () {
        const port = yield* freePort;
        return yield* withRailwayTunnel(
          optionsFor(port),
          Effect.sync(() => ({ pid: sshPid(), running: isRunning(sshPid()) })),
        );
      }),
    );
    expect(result.running).toBe(true);
    expect(isRunning(result.pid)).toBe(false);
  });

  test('kills ssh when use fails', async () => {
    const error = await withFakeSsh(
      FORWARDING_SSH,
      Effect.gen(function* () {
        const port = yield* freePort;
        return yield* Effect.flip(
          withRailwayTunnel(optionsFor(port), Effect.fail('boom')),
        );
      }),
    );
    expect(error).toBe('boom');
    expect(isRunning(sshPid())).toBe(false);
  });

  test('kills ssh when interrupted, after use has cleaned up', async () => {
    let cleanedUp = false;
    await withFakeSsh(
      FORWARDING_SSH,
      Effect.gen(function* () {
        const port = yield* freePort;
        const started = Promise.withResolvers<void>();
        const fiber = yield* Effect.forkChild(
          withRailwayTunnel(
            optionsFor(port),
            Effect.sync(() => started.resolve()).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.sync(() => {
                  cleanedUp = true;
                }),
              ),
            ),
          ),
        );
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(cleanedUp).toBe(true);
    expect(isRunning(sshPid())).toBe(false);
  });

  test('kills an ssh that ignores SIGTERM', async () => {
    await withFakeSsh(
      `process.on('SIGTERM', () => {});\n${FORWARDING_SSH}`,
      Effect.gen(function* () {
        const port = yield* freePort;
        yield* withRailwayTunnel(optionsFor(port), Effect.void);
      }),
    );
    expect(isRunning(sshPid())).toBe(false);
  });

  for (const [signal, exitCode] of [
    ['SIGUSR2', 255],
    ['SIGKILL', undefined],
  ] as const) {
    test(`ssh ending on ${signal} interrupts use and fails`, async () => {
      let interrupted = false;
      const exit = await withFakeSsh(
        FORWARDING_SSH,
        Effect.gen(function* () {
          const port = yield* freePort;
          return yield* Effect.exit(
            withRailwayTunnel(
              optionsFor(port),
              Effect.sync(() => process.kill(sshPid(), signal)).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  }),
                ),
              ),
            ),
          );
        }),
      );
      expect(interrupted).toBe(true);
      const error = Exit.isFailure(exit)
        ? Option.getOrThrow(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(error).toMatchObject({ _tag: 'TunnelExitedError', opened: true });
      expect(error instanceof TunnelExitedError && error.exitCode).toBe(
        exitCode,
      );
    });
  }

  test('ssh exiting before the tunnel opens never runs use', async () => {
    const used = join(directory, 'used');
    const error = await withFakeSsh(
      'process.exit(255)',
      Effect.gen(function* () {
        const port = yield* freePort;
        return yield* Effect.flip(
          withRailwayTunnel(
            optionsFor(port),
            Effect.promise(() => writeFile(used, '')),
          ),
        );
      }),
    );
    expect(existsSync(used)).toBe(false);
    expect(error).toMatchObject({
      _tag: 'TunnelExitedError',
      exitCode: 255,
      opened: false,
    });
    expect(error.message).toContain('registered with Railway');
  });

  test('a port another process answers on is not the tunnel', async () => {
    const foreign = await listen('127.0.0.1');
    const used = join(directory, 'used');
    const error = await withFakeSsh(
      'await Bun.sleep(300); process.exit(255)',
      Effect.flip(
        withRailwayTunnel(
          optionsFor(foreign.port),
          Effect.promise(() => writeFile(used, '')),
        ),
      ),
    );
    foreign.server.close();
    expect(existsSync(used)).toBe(false);
    expect(error).toMatchObject({ _tag: 'TunnelExitedError', opened: false });
  });

  test('kills ssh on SIGHUP, which its process group never receives', async () => {
    const listeners = process.listenerCount('SIGHUP');
    let duringCleanup = 0;
    const exit = await withFakeSsh(
      FORWARDING_SSH,
      Effect.gen(function* () {
        const port = yield* freePort;
        return yield* Effect.exit(
          withRailwayTunnel(
            optionsFor(port),
            Effect.sync(() => process.emit('SIGHUP')).pipe(
              Effect.andThen(Effect.never),
              // Where a second SIGHUP would land.
              Effect.ensuring(
                Effect.sync(() => {
                  duringCleanup = process.listenerCount('SIGHUP');
                }),
              ),
            ),
          ),
        );
      }),
    );
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(isRunning(sshPid())).toBe(false);
    expect(duringCleanup).toBe(listeners + 1);
    expect(process.listenerCount('SIGHUP')).toBe(listeners);
  });

  test('a missing ssh is a spawn error', async () => {
    const error = await Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missing = ChildProcessSpawner.make(() =>
        real.spawn(ChildProcess.make('/nonexistent/ssh', [])),
      );
      return yield* withRailwayTunnel(optionsFor(1), Effect.void).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missing),
        Effect.flip,
      );
    }).pipe(Effect.provide(BunServices.layer), Effect.runPromise);
    expect(error._tag).toBe('TunnelSpawnError');
  });
});
