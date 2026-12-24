import { Schema } from 'effect';

// None of these may carry a connection URL or any service variable's value.

export class NoReadOnlyUserError extends Schema.TaggedError<NoReadOnlyUserError>()(
  'NoReadOnlyUserError',
  { service: Schema.String, environment: Schema.String },
) {
  override get message(): string {
    return `${this.service} (${this.environment}) has no read-only user: READONLY_DATABASE_URL is not set on the Railway service`;
  }
}

export class ConnectionUrlError extends Schema.TaggedError<ConnectionUrlError>()(
  'ConnectionUrlError',
  { service: Schema.String, environment: Schema.String },
) {
  override get message(): string {
    return `READONLY_DATABASE_URL on ${this.service} (${this.environment}) is not a postgres:// URL on the service's own private domain; point at the database service itself and build the URL from its RAILWAY_PRIVATE_DOMAIN`;
  }
}

export class LocalPortUnavailableError extends Schema.TaggedError<LocalPortUnavailableError>()(
  'LocalPortUnavailableError',
  { port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `can't listen on 127.0.0.1:${this.port}; pick a different port`;
  }
}

export class TunnelSpawnError extends Schema.TaggedError<TunnelSpawnError>()(
  'TunnelSpawnError',
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "couldn't run ssh; check that OpenSSH is installed and on your PATH";
  }
}

export class TunnelNotReadyError extends Schema.TaggedError<TunnelNotReadyError>()(
  'TunnelNotReadyError',
  { seconds: Schema.Number },
) {
  override get message(): string {
    return `ssh did not open the tunnel within ${this.seconds} seconds`;
  }
}

export class TunnelExitedError extends Schema.TaggedError<TunnelExitedError>()(
  'TunnelExitedError',
  {
    /** Absent when ssh was killed by a signal. */
    exitCode: Schema.optional(Schema.Number),
    opened: Schema.Boolean,
  },
) {
  override get message(): string {
    const exit =
      this.exitCode === undefined
        ? 'ssh was killed'
        : `ssh exited with ${this.exitCode}`;
    return this.opened
      ? `the tunnel dropped (${exit})`
      : `${exit} before the tunnel opened. On "Permission denied", check that your SSH agent is running and that your public key is registered with Railway (\`railway ssh keys add\`), or pass the right identity file`;
  }
}
