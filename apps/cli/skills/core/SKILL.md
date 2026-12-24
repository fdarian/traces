---
name: core
description: Read logs, deployments, traces and errors of a deployed service (Vercel, Railway, Jaeger) with the traces CLI, and query its Railway Postgres read-only. Use when debugging production or preview behaviour, checking whether a fix deployed, finding what is failing and why, or looking at the data behind it.
---

# traces

Read logs, deployments and traces from Vercel, Railway and Jaeger through one CLI, and tunnel to a Railway Postgres as its read-only user. stdout carries records as compact text, the same layout piped or on a terminal; `--json` switches to JSON (one object per line); notes, hints and pagination go to stderr.

Flags and examples: `traces <command> --help`. Deeper topics are listed under References at the end.

## Resolution

The project comes from the repo's `traces.json` (found walking up from the cwd to the git root; `traces init` writes it), else the cwd's git remote or path is matched against the global config; `--project <name>` skips `traces.json` and picks from the global config. The service is the positional argument, and may be omitted when the project has exactly one (`traces errors` without one covers all services). A Railway service the config doesn't list is looked up by id or name in every Railway project the config uses; if it exists in exactly one, that one is used. When only the environment differs (one project, several environments), pass `--env <name>`. Global flags may come before the command. A project with several trace sources binds each service to one with `"tracing": "<source>"`; `spans` and `errors` read that source, `trace <id>` asks them all. Run `traces services` to see what matched, whether each provider and trace source is authenticated and reachable, and which source each service reads. Railway services need `railway.auth` in the config: a token (`{"keychain"}` or `{"env"}`, recommended for agents; over SSH or headless the keychain cannot prompt, so the user stores it with `traces secret set <name> --insecure-storage`) or `"cli"` for the logged-in `railway` CLI; see the config reference.

Global flags (not on `init` or `secret`; `skills` takes only `--json`): `--project <name>`, `--env <name>` (Railway environment name, or Vercel target: production | preview), `--config <path>`, `--json`.

## Commands

| Command | What it does |
| --- | --- |
| `traces init` | write traces.json at the git root from the linked Railway project and Vercel links |
| `traces services` | matched project, services, provider auth status |
| `traces logs [service]` | runtime logs, oldest to newest (also `--build`, `--http`) |
| `traces deploys [service]` | deployments: status, commit sha, branch, time, url |
| `traces errors [service]` | error logs and error spans grouped by fingerprint, most frequent first |
| `traces spans [service]` | search traces of a service in its trace source, oldest to newest |
| `traces trace <traceId>` | show one trace as a span tree, merged across the project's trace sources (`--source <name>` narrows) |
| `traces connect postgres [name]` | tunnel to a configured Railway Postgres as its read-only user: print the URL and hold, or run `-- <command>` through it |
| `traces secret set\|delete <name>` | store or remove a secret (tracing headers, the Railway token); `--insecure-storage` for SSH or headless |

## Recipes

| Goal | Commands |
| --- | --- |
| slow endpoint | `traces spans web --min-duration 1s` |
| failing log -> its trace | `traces logs web --level error --json` (copy a record's `traceId`), then `traces trace <traceId>` |
| what is failing anywhere | `traces errors --since 1d` (all services, logs and error spans, one list) |
| error group -> its trace | `traces errors --source traces --since 1d` (run a group's hint: `traces trace <id>`) |
| did my deploy add errors | `traces errors --since deploy` (read the groups with `new: true`), then `traces logs api --since deploy --level error` |
| why is prod 500ing | `traces errors api --since 1h`, then `traces logs api --level error --grep "<sample from above>"`, then `traces logs api --http --level error` (5xx requests) |
| did my fix deploy | `traces deploys api` (piped output has the full sha: compare it with `git rev-parse HEAD`; no commit shown: compare `createdAt` with the time of the push) |
| build failed | `traces logs web --build` |
| watch while reproducing | `traces logs api -f` |
| what happened at 14:05 | `traces logs api --since 2026-10-12T14:00:00Z --until 2026-10-12T14:10:00Z` |
| one bad deployment | `traces deploys api`, then `traces logs api --deploy <id> --level error` |
| older than this page | run the command from the `more:` line |
| query the database | `traces connect postgres -- psql -c "select 1"` (databases come from `databases` in the config; add the name when there are several) |
| preview or staging | `traces logs web --env preview` / `traces logs api --env staging` |

## References

Load one with `traces skills get core --file references/<name>.md`, or all of them after this page with `traces skills get core --full`.

- `config`: the config file, project matching, services, and how provider credentials and tracing headers are set up
- `tracing`: Jaeger and Railway trace sources: one or several per project, binding a service to its source, what `spans`/`errors` (one source) and `trace` (stitched) show, `tracing.url`, service names, attribute search, error detection from spans
- `output`: stdout text vs `--json`, stderr, exit codes, pagination, limits and provider retention
- `commands`: per-command output fields and notes for every command
