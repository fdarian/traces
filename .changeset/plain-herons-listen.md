---
"@traces/cli": minor
---

`traces` no longer loads the `.env` file of the folder it runs in: `{"env"}` secret refs, `VERCEL_TOKEN` and every other variable now come only from the real environment, and a command run through `connect postgres --` no longer inherits the file's variables.

If you kept a token in `.env`, export it in your shell (or load the file with a tool such as `direnv`), or for a `{"env"}` ref, store the token with `traces secret set <name>` and change the ref to `{"keychain": "<name>"}`.
