---
"@traces/cli": patch
---

A project can declare several trace sources. `tracing` in `traces.json` or the global config is still a single Jaeger object, or now a map of named sources; each service names the source it reads with `"tracing": "<source>"` (required once the project has more than one source). `spans` and `errors` read the source a service is bound to, and `traces trace <id>` asks every source and prints one merged span tree, with `--source <name>` (repeatable) to narrow and one stderr line per source saying what it returned. `traces services` checks every source and, with more than one, adds a SOURCE column.

Breaking, `traces services --json`:

- `tracing` is now a list of `{ name, provider, url, headers, check }`, one per source, instead of one object. The single-object form is reported as one source named `default`.
- `otelInJaeger` is renamed `otelInSource`; it is checked against the service's own source.
- Each service gains `traceSource`, the name of the source it reads.
