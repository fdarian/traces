# @traces/core

Pure domain layer: the trace/issue model, the `TraceBackend` interface, the Jaeger adapter (over Jaeger's `/api/v3` HTTP API, plus the legacy `/api/traces` for tag searches), the logs model with Railway/Vercel log adapters (`src/logs/`), and helpers (fingerprinting, message normalization). It owns no persistence — the issue store lives in `services/engine`.

## Stack
- Effect.ts (4.1.4)

## Dev
- `pnpm check:tsc` — typecheck
- `pnpm check:lint` — lint

## Architecture
- `src/index.ts` — the only entry point (`exports` in package.json); new public API is re-exported here; `src/backend.ts` — `TraceBackend`
- `src/jaeger.ts` — `makeJaegerBackend({ url, headers })` is the factory and needs `HttpClient`; `JaegerBackendLayer` wires it from `JAEGER_URL` (default `http://localhost:16686`)
- `src/traces/` — trace helpers for the CLI's `trace`, `spans` and `errors` commands, built on `TraceBackend`
  - `span-rows.ts` — `toSpanRows`: depth-first rows of a trace
  - `paging.ts` — window paging for Jaeger search
  - `error-scan.ts` — error-trace scan; groups error spans with `src/issues/fingerprint.ts`, so CLI error groups match issues
- `src/logs/` — provider-neutral log and deployment model; Railway and Vercel adapters are subfolders
- `src/databases/` — Railway Postgres lookup (read-only URL only) and the `ssh -L` tunnel to it; no error there may quote a variable's value, so a query returning credentials passes `secretResponse` to `RailwayClient.query`
- `src/issues/` — issue model and pure functions only
- Consumed at runtime by `services/engine`. `packages/react` only vendors its types (see that package's guard file)

## Gotchas
- Jaeger v2's v3 gateway ignores `query.attributes`, so `TraceQuery.attributes` is searched through the legacy `/api/traces` (`tags`), and its traces are summarized from spans in `mapLegacyTrace`; a host without that endpoint (404/405) gets a client-side match over `/api/v3/traces` instead (`traceMatchesAttributes`). `TraceBackend` exposes the two halves (`searchTagged`: none without the legacy API; `searchFullTraces`: one batch) and `attributePage` in `traces/paging.ts` pages them into the scan machinery, so the CLI sees the cap; `searchTraces` (the web) runs the same scan and drops the cap silently at 1000 traces
- `/api/v3/trace-summaries` is proto3 JSON, which omits zero fields: a missing `errorSpanCount` means 0
- `LogRecord.attrs` values are JSON-decoded and typed `unknown`; narrow before use, don't assume strings
- `LogRecord.traceId` / `spanId` are optional: set only when the attributes carry well-formed ids (`traceId`/`trace_id`, `spanId`/`span_id`; see `src/logs/normalize.ts`)
- `LogRecord.ts` is the provider's receive time and drives paging; `appTs` is the app's own clock (from `attrs.timestamp`), optional, and the one to compare with span times
