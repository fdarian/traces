---
"@traces/cli": minor
---

`traces connect postgres [name]` opens a tunnel to a Railway Postgres listed in the new `databases` config, always as the user of the service's `READONLY_DATABASE_URL`. It prints the local connection URL and holds the tunnel, or runs a command through it: `traces connect postgres -- psql`.

Older CLI versions reject unknown config keys, so everyone sharing a committed `traces.json` has to upgrade before `databases` is added to it.
