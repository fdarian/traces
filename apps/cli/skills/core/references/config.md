# Config

Lookup order:

1. `--config <path>`: a file in the [global config](#global-config) format (with `projects`), not a `traces.json`
2. `traces.json` at the git root, found walking up from the cwd (outside a git repo, only the cwd is checked). `traces init` writes it.
3. `~/.config/traces/config.json` (`$XDG_CONFIG_HOME/traces/config.json`)

`--project <name>` skips `traces.json` and picks that project from the global file. `traces services` reports which file was used (`configSource`: flag | repo | global; `matchedBy` is `repo` for `traces.json`).

## Global config


```json
{
  "projects": {
    "myapp": {
      "matcher": { "type": "git", "repo": "owner/repo" },
      "railway": { "auth": { "keychain": "myapp.railway" } },
      "services": {
        "web": { "provider": "vercel", "project": "myapp-web", "team": "my-team" },
        "api": {
          "provider": "railway",
          "project": "<railway project id>",
          "service": "api",
          "environment": "production"
        }
      }
    }
  }
}
```

- `matcher`: `{"type":"git","repo":"owner/repo"}` or `{"type":"path","path":"~/code/myapp"}`. Path wins over git; the longest path wins.
- Vercel `team` is optional (slug or id).
- Railway `service` and `environment` accept a name or an id; `environment` defaults to `production`.
- Railway auth: `railway.auth` (project level) is required only when a Railway service is used. Two forms:
  - A token: `{"keychain": "<name>"}` (store it with `traces secret set <name>`) or `{"env": "<VAR>"}`, no literal. It is a workspace or account token from railway.com/account/tokens, sent to Railway's GraphQL API over HTTP. Recommended for agents: it grants only Railway API access.
  - `"cli"`: use the logged-in `railway` CLI (`railway login`; the binary must be on PATH). Convenient locally, but the login lets anything that can run `railway` use every railway command, not just this CLI's reads.
  - Without `railway.auth` a Railway service exits 3 with a hint listing both.
- `{"keychain": "<name>"}` refs read `~/.config/traces/secrets.json` (`$XDG_CONFIG_HOME/traces/secrets.json`, mode 0600) first, then the OS keychain. The file is written only by `traces secret set <name> --insecure-storage`, plain text: the way to run over SSH or headless, where the keychain cannot prompt. The same config works on both.
- Vercel auth: `VERCEL_TOKEN` or the token the `vercel login` CLI stored.
- `.env` files are not read: `{"env"}` refs, `VERCEL_TOKEN` and every other variable come from the environment `traces` is started in. Export them in the shell, or load the file with the tool you run `traces` through.
- `otelService` (optional, any service entry) is the service name its trace source knows it by; it defaults to the service key, or to the Railway `service` name for a Railway service read from a Railway trace source. An entry with only `{"otelService": "x-data"}` is trace-only: logs, deploys and the log side of errors skip it (naming one there exits 2); the trace side of errors takes it.

- `tracing` (optional, any service entry) names the trace source the service reads. Required once the project declares more than one source; leave it out otherwise.

Tracing is configured per project: one source as a single object (`{provider: jaeger, url}` or `{provider: railway, project, environment?}`), or several as a map of named sources, with each service naming its own. A Railway source reuses `railway.auth`. See [tracing](tracing.md) for the shapes, the three config errors (unknown source, `tracing` on a service when the project has none, missing `tracing` when the project has several; an empty map is rejected too) and what each command shows.

## Databases

Optional `databases`, next to `services` in `traces.json` or in a project of the global file. Only `traces connect` reads it.

```json
"databases": {
  "main": {
    "engine": "postgres",
    "provider": "railway",
    "project": "<railway-project-id>",
    "service": "<database-service>",
    "environment": "production"
  }
}
```

- `engine` is `postgres` and `provider` is `railway`; both are required. `service` and `environment` accept a name or an id; `environment` defaults to `production`.
- Auth is the project's `railway.auth`.
- The URL comes from the `READONLY_DATABASE_URL` variable of that Railway service, never from `DATABASE_URL`. Without it `connect` fails (exit 3). Create a read-only role in the database, then set the variable to `postgresql://<user>:<password>@${{RAILWAY_PRIVATE_DOMAIN}}:5432/<database>`: it has to point at the service's own private domain. Percent-encode any `/`, `?`, `#` or `%` in the user or password (`%2F`, `%3F`, `%23`, `%25`).
- Opening the tunnel needs OpenSSH and an SSH key registered with Railway (`railway ssh keys add`), whatever `railway.auth` is.

## Repo traces.json

One project, no `projects` map and no `matcher`: the file's location is the matcher.

```json
{
  "name": "myapp",
  "railway": { "auth": { "keychain": "myapp.railway" } },
  "tracing": { "provider": "jaeger", "url": "https://jaeger.example.com" },
  "services": {
    "web": { "provider": "railway", "project": "<railway-project-id>", "service": "web" }
  }
}
```

- `name` is optional and defaults to the git root's folder name; `railway`, `tracing` (single source or named map), `services` and `databases` take the same shape as a project in the global file. `"$schema"` is allowed and ignored; unknown keys are an error.
- Safe to commit: header secrets and the Railway token are `{"keychain"}` / `{"env"}` refs. Keep literal header values in the global file.
- `traces init` writes `services` (and `tracing` with `--jaeger-url`), plus `"railway": {"auth": "cli"}` when it writes a Railway service; swap in a token ref by hand if you prefer. See `traces skills get core --file references/commands.md` for what init discovers.
