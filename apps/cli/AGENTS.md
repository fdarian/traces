# @traces/cli

`traces` — unified logs/deploys CLI over Vercel and Railway, built for agents; `connect postgres` tunnels to a Railway Postgres.

## Stack
- Effect v4 (`effect/cli`, `effect/process`, `effect/http`, `effect/FileSystem`) + `@effect/platform-bun`

## Dev
- `bun src/main.ts --help` — run the CLI
- `bun check:tsc` / `bun check:lint` / `bun test`

## Release
- Add a changeset (`pnpm changeset`), merge, then merge the Version Packages PR: `.github/workflows/release.yml` builds the binaries (`bun run build:bin --target=bun-<os>-<arch> --outfile dist/bin/<os>-<arch>/traces`), uploads them to the `@traces/cli@<version>` GitHub Release and updates the Homebrew formula (`scripts/update-homebrew.ts`). Not published to npm. If the release job fails after tagging, delete the `@traces/cli@<version>` tag and GitHub Release, then run the `release` workflow by hand (workflow_dispatch) to rebuild and re-upload.

## Notes
- `build:bin` passes `--no-compile-autoload-dotenv`: the binary runs inside other people's repos, so it must not pick up their `.env`. `bun src/main.ts` still loads it.
- Provider adapters live in `@traces/core` (`packages/core/src/logs/`); this app owns config, project matching, commands, and output.
- Help is the Effect framework's own: each command's description, flag descriptions and examples live on its `Command` / `Flag` / `Argument` in `src/commands/*.ts` (and `globalOptions` in `src/resolve.ts`). Only `--help` and `--version` (reads `package.json`) are built-in flags, and `parseErrorPresenter` (`src/output.ts`) keeps parse errors to the one-line `error:` + `hint:` on stderr with no usage block.
- Long-form guidance (resolution, config, tracing, output/exit codes/limits, recipes) is markdown under `skills/`, one directory per skill (`skills/core/SKILL.md` + `references/*.md`), so each is also a valid Claude Code skill. `traces skills` is the `effect-cli-skills` library (`skills({ cli: 'traces' })` in `main.ts`): `list`, `get <name> [--full | --file <path>]` (frontmatter stripped from SKILL.md), `stub <name>`. The skills are baked in by the Bun macro in `src/skills.macro.ts`, so `skills/` is embedded when the CLI starts or compiles, not read from disk at run time; in `renderError` (`src/output.ts`) its usage errors (unknown skill or file, bad path, conflicting flags) exit 2 and `InvalidSkill`, a shipped skill that breaks the layout, exits 1. The root description points agents at `traces skills get core`.
- The limits in `skills/core/references/output.md` are literal numbers, update them with `src/limits.ts`. A new reference file needs a line in the References list at the end of `SKILL.md`.
- Railway GraphQL goes through one `RailwayClient` (`packages/core/src/logs/railway/`), picked by `resolveRailwayClient` in `src/resolve.ts` from the project's `railway.auth`: a `SecretRef` token uses `http-client.ts` (HTTP, bearer); `"cli"` uses `cli-client.ts` (spawns the logged-in `railway api`). The token is recommended for agents: the CLI login exposes every `railway` command. `traces services` probes either with the same project read (`checkRailwayAccess`).
- `connect postgres`: the lookup and ssh tunnel are in `packages/core/src/databases/`. What follows `--` is cut off argv in `main.ts` (`splitCommandTail`) because `effect/cli` would read it as positional arguments. `src/child-command.ts` takes `SIGINT`/`SIGTERM`/`SIGQUIT` from `BunRuntime.runMain` while the command runs, so keep its terminal tests (a real pty) when changing it. `connect` output and errors never include the URL or password, except hold mode's stdout.
- Adapter tests, fixtures and fakes live in `packages/core/test`; config, matcher and output tests live here.
- stdout carries one record type only (text by default, JSON only with `--json`; piped text is plain with full ids, a terminal adds color, 8-char ids and 7-char commit shas); hints and pagination go to stderr.
