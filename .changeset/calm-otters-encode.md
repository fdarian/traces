---
"@traces/cli": patch
---

`connect postgres -- <command>` says it cannot run a file that exists but is not executable, instead of "command not found". The config docs and the bad-URL hint say to percent-encode `/`, `?`, `#` and `%` in the read-only user's password, and the docs say which format `--config` takes.
