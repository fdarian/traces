import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { constants } from 'node:os';
import { Effect } from 'effect';
import { UsageError } from '#/errors.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGQUIT'] as const;
const KILL_AFTER_MS = 2000;

const commandNotFound = (command: string) =>
  new UsageError({
    message: `command not found: ${command}`,
    hint: 'what follows `--` is run directly, not by a shell; for pipes use `-- sh -c "..."`',
  });

const notRunnable = (command: string, code?: string) =>
  new UsageError({
    message: `cannot run ${command}${code === undefined ? '' : ` (${code})`}`,
    hint: 'check that it is an executable file',
  });

/** For a command `Bun.which` does not find: a path can exist and still not be one. */
export const unresolvedCommand = (command: string) =>
  command.includes('/') && existsSync(command)
    ? notRunnable(command)
    : commandNotFound(command);

/** Opening `/dev/tty` works only with one, however stdin, stdout and stderr are redirected. */
const hasControllingTerminal = () => {
  try {
    closeSync(openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
};

/**
 * While the command runs, signals are its business: we outlive it so that its
 * exit code is ours and the tunnel stays up (a Ctrl+C in psql cancels a query).
 * A terminal signals the whole process group, so passing Ctrl+C on would deliver
 * it twice; without a terminal the signal may have been sent to us alone.
 */
const takeSignals = (deliver: (signal: NodeJS.Signals) => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const fromTerminal = hasControllingTerminal();
      return SIGNALS.map((signal) => {
        const others = process.listeners(signal);
        const listener = () => {
          if (signal === 'SIGTERM' || !fromTerminal) deliver(signal);
        };
        process.on(signal, listener);
        // These would interrupt the run and kill the command.
        for (const other of others) process.off(signal, other);
        return { signal, listener, others };
      });
    }),
    (taken) =>
      Effect.sync(() => {
        for (const entry of taken) {
          for (const other of entry.others) process.on(entry.signal, other);
          process.off(entry.signal, entry.listener);
        }
      }),
  );

const hasExited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

const stop = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    // No pid: it never started.
    if (child.pid === undefined || hasExited(child)) {
      resume(Effect.void);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      resume(Effect.void);
    });
    child.kill('SIGTERM');
  });

const cannotRun = (command: string, error: unknown) => {
  const code =
    error instanceof Error && 'code' in error ? String(error.code) : undefined;
  return code === 'ENOENT'
    ? commandNotFound(command)
    : notRunnable(command, code);
};

const exitCodeOf = (command: string, child: ChildProcess) =>
  Effect.callback<number, UsageError>((resume) => {
    const settle = () => {
      if (child.signalCode !== null) {
        resume(Effect.succeed(128 + constants.signals[child.signalCode]));
      } else if (child.exitCode !== null) {
        resume(Effect.succeed(child.exitCode));
      }
    };
    child.once('error', (error) => resume(cannotRun(command, error)));
    child.once('exit', settle);
    settle();
  });

/**
 * Runs `command` on our own stdin, stdout and stderr, in our process group, and
 * returns its exit code (128 + the signal's number when a signal ended it).
 * Interrupting stops it. `environment` is applied over ours.
 */
export const runChildCommand = (
  command: string,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      let running: ChildProcess | undefined;
      yield* takeSignals((signal) => running?.kill(signal));
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const env = { ...process.env, ...environment };
            for (const [name, value] of Object.entries(environment)) {
              if (value === undefined) delete env[name];
            }
            running = spawn(command, args, { stdio: 'inherit', env });
            return running;
          },
          // The thrown error is not kept: it can carry the spawn options.
          catch: (error) => cannotRun(command, error),
        }),
        stop,
      );
      return yield* exitCodeOf(command, child);
    }),
  );
