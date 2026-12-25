# @traces/cli

## 0.2.0

### Minor Changes

- f1fc192: `traces` no longer loads the `.env` file of the folder it runs in: `{"env"}` secret refs, `VERCEL_TOKEN` and every other variable now come only from the real environment, and a command run through `connect postgres --` no longer inherits the file's variables.
  
  If you kept a token in `.env`, export it in your shell (or load the file with a tool such as `direnv`), or for a `{"env"}` ref, store the token with `traces secret set <name>` and change the ref to `{"keychain": "<name>"}`.
- 4ee1f36: `traces connect postgres [name]` opens a tunnel to a Railway Postgres listed in the new `databases` config, always as the user of the service's `READONLY_DATABASE_URL`. It prints the local connection URL and holds the tunnel, or runs a command through it: `traces connect postgres -- psql`.
  
  Older CLI versions reject unknown config keys, so everyone sharing a committed `traces.json` has to upgrade before `databases` is added to it.

### Patch Changes

- 0597596: `connect postgres -- <command>` says it cannot run a file that exists but is not executable, instead of "command not found". The config docs and the bad-URL hint say to percent-encode `/`, `?`, `#` and `%` in the read-only user's password, and the docs say which format `--config` takes.

## 0.1.3

### Patch Changes

- 1c8748d: A project can declare several trace sources. `tracing` in `traces.json` or the global config is still a single Jaeger object, or now a map of named sources; each service names the source it reads with `"tracing": "<source>"` (required once the project has more than one source). `spans` and `errors` read the source a service is bound to, and `traces trace <id>` asks every source and prints one merged span tree, with `--source <name>` (repeatable) to narrow and one stderr line per source saying what it returned. `traces services` checks every source and, with more than one, adds a SOURCE column.
  
  Breaking, `traces services --json`:
  
  - `tracing` is now a list of `{ name, provider, url, headers, check }`, one per source, instead of one object. The single-object form is reported as one source named `default`.
  - `otelInJaeger` is renamed `otelInSource`; it is checked against the service's own source.
  - Each service gains `traceSource`, the name of the source it reads.
- 1c8748d: Railway is now a trace source. In `tracing`, `{ "provider": "railway", "project": "<id>", "environment": "production" }` reads the spans Railway stores for the project, using the project's `railway.auth` (an account or workspace token; project tokens are rejected). `environment` is a name or id and follows the same rules as a Railway service, including the global `--env` flag. `spans`, `errors`, `services` and `trace` work against it, and `trace <id>` joins Railway spans with another source's when they share a trace id. A Railway service's `otelService` is its Railway service name; start times have millisecond precision.
  
  `traces services --json` gives a Railway source's entry `{ name, provider, project, environment, check }` instead of `url` and `headers`.

## 0.1.2

### Patch Changes

- b24ae92: `traces secret set <name> --insecure-storage` stores a secret in `~/.config/traces/secrets.json` (plain text, mode 0600) for SSH and headless machines where the keychain cannot prompt. Secrets are read from the file first, then the keychain; `traces services` shows which store each came from and warns about a too-open file or a name in both.

## 0.1.1

### Patch Changes

- 6c30ab5: Report a nested response-schema mismatch from a successful Jaeger response as a traces bug instead of suggesting the URL is wrong.
- Updated dependencies [6c30ab5]
  - @traces/core@0.0.1

## 0.1.0

### Minor Changes

- a80ee9c: Initial release: prebuilt `traces` binaries on GitHub Releases and Homebrew (`brew install fdarian/tap/traces`).
