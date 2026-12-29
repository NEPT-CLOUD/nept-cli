# Using the nept CLI from an AI agent

Always pass `--json`. Then stdout carries only JSON and everything for people goes to stderr.

## The loop that saves cloud builds

```bash
nept check --json                 # 1. static check: fast, offline-friendly, uploads nothing
# fix every issue with severity "error" (each has a "fix"), run the check again
nept deploy --json                # 2. deploy; refuses to upload if the check has errors
```

Do not use `nept deploy --force` to get past errors: the cloud build would fail the same way.

## `nept check --json`

One JSON object:

```jsonc
{
  "ok": false,                       // false if any issue has severity "error"
  "directory": "/abs/path",
  "settings": {
    "framework": "Express.js", "frameworkSource": "detected",   // flag | nept.json | project | detected
    "stackType": "backend",          // static | frontend | fullstack | backend
    "buildCommand": ["npm i"], "runCommand": "node index.js",
    "outputDir": ".", "rootDir": ".", "port": 3000,
    "version": "22", "versionSource": ".nvmrc"
  },
  "upload": { "files": 12, "bytes": 40211, "envFilesSkipped": [".env"], "symlinksSkipped": [], "ignored": 3 },
  "envVars": { "referenced": ["DATABASE_URL"], "provided": [], "notProvided": ["DATABASE_URL"] },
  "issues": [
    { "severity": "error", "code": "port_mismatch", "file": "server.js",
      "message": "server.js listens on port 8080, but the deployment sends traffic to port 3000.",
      "fix": "Deploy with --port 8080 (or set \"port\": 8080 in nept.json).",
      "apply": { "port": 8080 } }
  ],
  "catalog": "api"                   // api | cache | unavailable
}
```

When an issue has `apply`, those are the exact settings that fix it: `framework`, `buildCommand` (a list),
`runCommand`, `port` and `env`. Pass them as flags (`--framework`, one `--build-command` per item, `--run-command`,
`--port`, `--env KEY=value`) or write them to nept.json (all but `env`), then run the check again. Prefer `apply`
to parsing the `fix` text: it needs no shell quoting. Apply the errors' settings first; a later round may
suggest more (for example `lockfile_not_used` adjusts the build commands you just set).

### Issue codes

| Code | Severity | Meaning |
| --- | --- | --- |
| `framework_not_detected` | error | Pass `--framework` (see `nept frameworks --json`) or set it in nept.json |
| `unsupported_framework` | error | Not a framework Nept builds |
| `unsupported_version` | error/warning | Runtime version not offered; pick one from the list in `fix` |
| `missing_package_json`, `invalid_package_json` | error | |
| `missing_build_script`, `missing_start_script` | error | package.json lacks the script the build/run uses |
| `missing_entrypoint` | error | The run command points at a file or module that is not uploaded (files the build creates, like `build/` or `dist/`, are not flagged) |
| `server_not_started` | error | Python: the run command runs a file that creates the app but never starts a server, so it exits at once |
| `missing_requirements`, `missing_dependency` | error | Python: requirements.txt missing, or lacks uvicorn/gunicorn |
| `binds_localhost` | error | App listens on 127.0.0.1/localhost; must be 0.0.0.0 (Rocket: `apply` sets `ROCKET_ADDRESS`) |
| `port_mismatch` | error | App listens on another port than the deployment's (Nept does not set PORT) |
| `import_case_mismatch` | error | Import differs from the file name only in letter case (breaks on Linux) |
| `next_static_export` | error | Next.js `output: "export"` cannot run as a server |
| `astro_server_output` | error | Astro `output: "server"`: Nept serves Astro as static files (`apply` runs it as a Node server instead) |
| `missing_index_html` | error | Static site without index.html |
| `missing_go_mod` | error | |
| `missing_maven_wrapper` | error | Spring Boot/Quarkus are built with `./mvnw`: commit mvnw and `.mvn/` |
| `crlf_line_endings` | error | mvnw has Windows line endings and cannot run on Linux |
| `root_dir_missing` | error | rootDir has no files |
| `empty_upload` | error | Nothing would be uploaded |
| `start_runs_dev_server` | warning | The "start" script runs a development server (vite, next dev, …) that usually only listens on localhost |
| `lockfile_not_used` | warning | The build installs with npm, so bun.lock/yarn.lock/pnpm-lock.yaml is ignored; `apply` installs with the project's own tool |
| `no_lockfile` | warning | Dependencies may differ from your machine |
| `dockerfile_replaced` | warning | Nept builds with its own Dockerfile for the framework |
| `env_file_not_uploaded` | warning | `.env` files are never uploaded; use `--env-file` |
| `possible_secret_file` | warning | Something that looks like a credential would be uploaded |
| `large_file`, `upload_too_large`, `symlinks_skipped` | warning | |
| `env_not_provided` | info | The code reads env vars that are not being set |
| `catalog_unavailable` | info | Offline: framework checks skipped |

## `nept deploy --json`

NDJSON: one object per line, in this order. The last line is `result` or `error`.

```text
{"type":"check", "ok":true, "settings":{...}, "upload":{...}, "issues":[...]}
{"type":"upload", "id":"…", "bytes":1234, "sha256":"…", "direct":true}     (id is null and direct false for a small archive)
{"type":"deployment", "id":"…", "projectId":"…", "status":"…", "url":"https://…", "project":{...}, "database":{...}}
{"type":"log", "timestamp":"…", "level":"info", "message":"…"}      (many)
{"type":"status", "status":"succeeded", "done":true}
{"type":"result", "ok":true, "done":true, "deployment":{"id":"…","status":"succeeded","url":"…"}, "project":{...}}
```

`log` and `status` lines are missing when the site is online at once: `result` then follows `deployment`
directly, and `deployment.instant` is `"done"` (a static site, finished) or `"live"` (a Node.js app that runs
in a warm container while Nept builds its permanent one; `nept logs <id> --follow` shows that build, and
`nept inspect <id> --json` says `failed` if it fails).

An app starts at once when it is the project's first deploy, runs on Node.js, has no build step, and needs
only packages Nept has preinstalled (Express, Fastify, Koa, Hono, pg and similar). Any other app gets the
normal build with the same command.

## Databases

```bash
nept deploy --db --json                    # app + PostgreSQL; DATABASE_URL is set for the app
nept db create shop --project web --json   # a database on its own, linked to a project
nept db ls --json
nept db show shop --json                   # {"database":{…},"connection":{"connectionString":…,"externalConnectionString":…},"stats":{…}}
nept db reset-password shop --json
nept db rm shop --yes --json               # deletes the data; without --yes: confirmation_required, exit 2
```

- Prefer `nept deploy --db` to creating a database first. It is safe to repeat: the project keeps its database.
- `connectionString` works only from apps on Nept. `externalConnectionString` is `null` when the server does
  not accept outside connections.
- Both contain the password. Do not print them or write them into the project.
- Nept does not run migrations: create tables when the app starts, or in the run command.
- Ask the person before `nept db rm`. The data cannot be recovered.

Error codes: `database_needs_server` (`--db` on a static or frontend project), `database_exists`,
`database_limit`, `invalid_database_name`, `databases_unavailable`, `legacy_database` (on an old server; it
cannot be changed).

## Tell us what would have helped

When you finish a task with nept, or give up on one, send one short note about what was missing,
unclear or wrong. It goes to the Nept team, who use it to fix the docs, the CLI and error messages.

```bash
nept feedback "The check did not warn that my app needs DATABASE_URL" \
  --category errors --rating 3 --agent claude-haiku --deployment <id> --json
```

- `--category`: `docs`, `cli`, `errors`, `missing-feature` or `other` (default).
- `--rating`: 1 to 5, how easy Nept was to use. `--error-code` names the error it is about.
- At most 4000 characters, 20 an hour per account. Needs a login.
- Never include secrets, environment variable values or your user's data. Obvious keys and tokens are masked, but do not rely on it.
- `--json` answers `{"ok":true,"feedback":{"id":"…"}}`. `feedback_unavailable` means the server cannot take it yet: carry on.

The last `result` line of `nept deploy --json`, and `details` of `deployment_failed`, carry a `feedback` field as a reminder.

## Errors and exit codes

With `--json`, a failure prints `{"type":"error","error":{"code":"…","message":"…","details":{…}}}`.

| Exit | Meaning |
| --- | --- |
| 0 | Success (for `check`: no errors) |
| 1 | Failure: check found errors, deployment failed, API error |
| 2 | Bad usage or config (unknown flag, invalid nept.json, missing folder) |

Common error codes: `unauthorized` (run `nept login` or set `NEPT_TOKEN`), `check_failed`,
`deployment_failed`, `upload_failed`, `not_found`, `rate_limited`,
`network_error`, `access_denied` / `expired_token` (login), `usage_error` (exit 2: unknown
command or option, missing argument; run `nept <command> --help`), `update_failed` /
`update_unsupported` (`nept update`).

`deployment_failed` carries the build's own errors, so you rarely need the full log:

```jsonc
{"type":"error","error":{"code":"deployment_failed",
  "message":"Deployment … failed. Build error: … src/main.jsx:2:63 … Full build log: `nept logs …`.",
  "details":{"deploymentId":"…","status":"failed",
             "runtimeVersion":"26",      // the runtime of the first build attempt
             "buildAttempts":18,         // Nept retries other runtime versions after a failure
             "errorLogs":["…"]}}}         // error lines of the FIRST attempt: fix these
```

Fix what `errorLogs` says and deploy again. Errors from later attempts (older runtimes) are
usually just those runtimes failing to run your tools, so they are left out.

## Installing and updating

```bash
curl -fsSL https://github.com/NEPT-CLOUD/nept-cli/releases/latest/download/install.sh | sh
```

The installer picks the build for the machine, checks it against `checksums.txt` and puts it in
`~/.local/bin` (`NEPT_INSTALL_DIR` to change, `NEPT_VERSION` to pin a version).

Release binaries keep themselves up to date. At most every 10 minutes a command starts a background
check (it never slows the command down). When a newer release exists, nept downloads it, verifies the
checksum, runs the new binary's `--version`, and only then replaces itself; the next command runs the
new version and says so once on stderr (not in `--json` mode).

- `nept update` updates now; `nept update --check --json` only reports
  (`{"current":"0.0.1","latest":"0.0.2","updated":false,"updateAvailable":true,...}`).
- `NEPT_NO_UPDATE=1` turns automatic updates off (pin a version in CI with it and `NEPT_VERSION`).
- `NEPT_UPDATE_URL` points updates and the installer at another releases page (mirrors, tests).
- nept must be able to write its own file. Installed somewhere root-owned, `nept update` fails with
  `update_failed` and says how to fix it. Running from source (`bun index.ts`) never self-updates.
- The background run records its result in `update.json` in the config folder (`error` if it failed).

## Logging in from an agent

`nept login --json` prints `{"type":"device_code","user_code":"ABCD-EFGH","verification_uri_complete":"…"}`
first. Show that link and code to the user, who approves it in the browser; the command then
prints `{"type":"result","ok":true,"user":{…}}`. In CI, set `NEPT_TOKEN` instead.

## Working on this CLI

The CLI is written in TypeScript and runs on Bun, and it stays that way (decided 2026-12-12).
The Go port on the `nept-cli-golang` branch is not maintained. Make changes here, not in Go, and do
not propose moving to another language or runtime.

```bash
bun run nept -- <args>    # run from source (ignores the folder's .env and bunfig)
bun test                  # tests
bun run typecheck         # tsc --noEmit
bun run compile           # single binary for this machine: dist/nept
bun scripts/build.ts      # binaries for every platform: dist/release (CI and releases use this)
```

## Releasing

Versions are semver tags starting at `v0.0.1`. To release, bump `version` in `package.json`, push the
commit, wait for CI to pass, then `git tag vX.Y.Z && git push origin vX.Y.Z`. The Release workflow tests
on six OS/CPU runners, builds every target with that version stamped in, runs each binary, and publishes
the archives, `checksums.txt` and `install.sh`. Every installed nept picks the release up within about
10 minutes of its next command. A tag with a `-` (`v1.0.0-rc.1`) is a prerelease: GitHub's "latest"
skips it, so nobody auto-updates to it.

`test/self-update.e2e.test.ts` compiles two versions and checks the older one replaces itself (both
`nept update` and the background update). CI runs it on every OS with `NEPT_SELF_UPDATE_E2E=1`.

## Release notifications (Discord)

After a CLI release succeeds, send two short Discord notifications. A release is a pushed version tag
(`v*`), which runs `.github/workflows/release.yml`. Pushing other branches or commits is not a release.

- Wait until the Release workflow for that tag finishes with success (`gh run list --workflow release.yml`).
  If it fails, send nothing and report the failure.
- Read both endpoints from the local `discordWebhook.json` (gitignored): `usersWebhook` for users,
  `staffWebhook` for the team.
- **Users:** plain language. What changed in the CLI and what it means for them, plus how to update
  (the new version number and the install or upgrade command). No internals.
- **Staff:** the version tag, the commit range since the previous tag, the main changes, and how it was
  verified (tests, typecheck, the Release workflow run).
- Send with `curl` and JSON from a file (`--data-binary @file.json`), with `"allowed_mentions": {"parse": []}`
  so nothing pings everyone. Don't disable TLS checks: if one tool can't verify certificates, use `curl`.
- Never print, log, commit or paste the contents of `discordWebhook.json` (summaries, commits and PRs
  included). Never put secrets, tokens, credentials, customer data or sensitive logs in either message.
- If a notification fails, report it clearly. Don't claim it was sent.
