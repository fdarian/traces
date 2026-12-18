# Tracing

Per project, optional; trace commands (`spans`, `trace`, the trace side of `errors`) exit 2 without it. A project declares one trace source, or several when its services send spans to different backends. Providers: `jaeger` and `railway` (Railway's own trace store).

```json
"tracing": {
  "provider": "jaeger",
  "url": "https://host/optional/base/path",
  "headers": { "X-API-Key": { "keychain": "myapp.jaeger" } }
}
```

- `url`: the Jaeger query base URL as exposed to you: a subdomain or proxied path that serves `/api/v3` and `/api/traces` (a reverse-proxy path prefix is kept). `traces services` verifies the URL with one request.
- Header values: a literal string, `{"env": "NAME"}` or `{"keychain": "<name>"}`. Secrets are read only when a trace command runs, never by log commands.

## Railway as a trace source

```json
"railway": { "auth": { "keychain": "myapp.railway" } },
"tracing": { "provider": "railway", "project": "<railway project id>", "environment": "production" }
```

- Reads the spans Railway stores for the project's services; nothing to run besides tracing enabled on the Railway side. It reuses the project's `railway.auth` (the same token or `"cli"` login Railway services use) and, like a Railway service, resolves `environment` (a name or an id; default `production`) and lets the global `--env <name>` override it. A project that reads Railway traces needs `railway.auth`; without it the trace commands fail like a Railway service does.
- The token must be a Railway account or workspace token: Railway's query API rejects project tokens, and an environment it does not recognize also answers "Not Authorized". Both surface as `tracing backend rejected the credentials` (exit 3) with that hint.
- A Railway source files spans under the **Railway service name** (the names `traces services` lists under the source), not the OTel `service.name`; spans from Railway's edge proxy are filed under `railway-edge`. A Railway service (one with `"provider": "railway"`) read from a Railway source is queried by its config `service` with no `otelService` needed (`service` may be a Railway service name or id: the source's `service=` filter takes either, and `traces services` looks an id up to its name in the Railway project before checking the listing); set `otelService` only to read a different name. A trace-only entry, or a Vercel service, must set `"otelService": "<railway service name>"`. A name the environment does not have fails with a bad-response error (exit 1) whose hint says so, rather than an empty result.
- Span start times have millisecond precision (Jaeger's are nanoseconds), so spans of one trace can tie on start time. Retention is the Railway plan's, at most 30 days read; older traces come back not found.
- Railway files every span that lacks a propagated trace context under the all-zero trace id. That pseudo-trace is left out of `spans` and `errors`, and `trace 00000000000000000000000000000000` reports it not found. Only spans that carry a propagated W3C trace id form a trace, which is what lets `trace <id>` join them to spans another source holds.
- `--attr`, `--errors`, `--op`, `--min-duration` and `--max-duration` work as on Jaeger; attributes match span attributes.
- Railway rate-limits the API per workspace; a large `errors` scan over several services can hit it.

## Several trace sources

`tracing` can instead be a map of named sources (letters, numbers, `_` and `-`), each shaped like one of the objects above. Each service then names the source it reads with `"tracing": "<source>"`:

```json
{
  "tracing": {
    "main": { "provider": "jaeger", "url": "https://jaeger.example.com" },
    "edge": { "provider": "railway", "project": "<railway project id>", "environment": "production" }
  },
  "services": {
    "web": { "provider": "vercel", "project": "acme-web", "tracing": "main" },
    "api": { "provider": "railway", "project": "<id>", "service": "api", "tracing": "edge" }
  }
}
```

- The single object is a project with one source named `default`; a service never needs `tracing` while the project has one source.
- With more than one source, every service must name one, trace-only entries included. Three mistakes are config errors (exit 2) that name the offending `services.<name>.tracing`: a service naming a source the project does not declare, a service setting `tracing` when the project has none, and a service with no `tracing` when the project declares several. An empty map (`"tracing": {}`) is rejected too.
- Which source a service reads is fixed by its config entry; nothing is discovered. A service bound to a source that does not report its `otelService` shows `– no spans` in `traces services`. When the source itself is unreachable, unauthorized or errors, the check cannot tell, so the service shows no verdict and its `--json` entry has no `otelInSource` key (unknown, not `false`).

## Which view you get

- `spans <service>` and `errors` read the service's own source. A search row (span count, error count, duration, `services`) describes only what that source holds of the trace, so a trace that continues in another source shows a fragment. `errors` scans each source separately and sets a trace group's `provider` from it; two services in different sources are never merged, even when their `otelService` is the same string.
- Only `trace <traceId>` crosses sources. It asks every source of the project at once, drops duplicate span ids (the first source in declaration order wins) and prints one tree, so a parent in one source and its child in another join. `--source <name>` (repeatable) asks only those sources; an unknown name exits 2 and the hint lists the declared ones. A span whose parent no source returned prints as a root.
- When the project declares more than one source, `trace` prints one stderr line per asked source: `main: 12 spans`, `edge: not found`, `edge: unreachable` (also `bad response`, `unauthorized`, and `unavailable` when the source's backend could not be built, e.g. a header secret that does not resolve), followed by an `error: <source>: ...` line with the reason for each failure. The lines print when the command fails too, before the error. When it fails with a source's error, that error is the final `error:` line (without the `<source>:` prefix) and is not repeated. A single-source project prints none, so its output is unchanged. This holds even when `--source` narrows a multi-source project to one.
- Spans from the sources that answered are shown even when another source failed or missed, and the exit code stays 0. `trace` fails only when no source returned spans: every source missed (trace not found, exit 1), or at least one errored or could not be built, in which case the first such error in declaration order is reported (exit 1, or 3 for `unauthorized`). A tree with unexpected roots usually means a source failed: read the stderr lines.
- `errors` labels a failing source `error: tracing (<source>): ...` when the project has several, `error: tracing: ...` when it has one.

## One-time secret setup

Run by the user (agents cannot answer the hidden prompt):

```
traces secret set myapp.jaeger
pbpaste | traces secret set myapp.jaeger
pbpaste | traces secret set myapp.jaeger --insecure-storage
```

The last form writes `~/.config/traces/secrets.json` (plain text, mode 0600) instead of the keychain: use it over SSH or headless, where the keychain cannot prompt. A name in the file wins over the keychain.

`traces services` shows, per source, the URL (a Railway source shows its project and environment instead), each referenced secret as present (and from which store) or missing, whether the URL answers (reachable, unauthorized or error), and the `otelService` per service checked against that service's own source, flagging any the source does not report. A missing secret or env var is reported in that output (the `traces secret set <ref>` fix on the next line) and the command still exits 0.
