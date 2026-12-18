---
"@traces/cli": patch
---

Railway is now a trace source. In `tracing`, `{ "provider": "railway", "project": "<id>", "environment": "production" }` reads the spans Railway stores for the project, using the project's `railway.auth` (an account or workspace token; project tokens are rejected). `environment` is a name or id and follows the same rules as a Railway service, including the global `--env` flag. `spans`, `errors`, `services` and `trace` work against it, and `trace <id>` joins Railway spans with another source's when they share a trace id. A Railway service's `otelService` is its Railway service name; start times have millisecond precision.

`traces services --json` gives a Railway source's entry `{ name, provider, project, environment, check }` instead of `url` and `headers`.
