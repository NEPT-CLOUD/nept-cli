# nept CLI: how each command works

This page explains what every `nept` command does step by step: what it reads, what it
calls, what it prints, and when it fails. For a short overview see the [README](../README.md);
for scripting and AI agents see [AGENTS.md](../AGENTS.md).

- [The big picture](#the-big-picture)
- [Conventions that apply to every command](#conventions-that-apply-to-every-command)
- [Commands](#commands): [login](#nept-login) · [logout](#nept-logout) · [whoami](#nept-whoami) · [check](#nept-check-dir) · [deploy](#nept-deploy-dir) · [link](#nept-link-dir) · [projects](#nept-projects) · [ls](#nept-ls-project) · [inspect](#nept-inspect-deployment) · [logs](#nept-logs-deployment) · [frameworks](#nept-frameworks)
- [Files the CLI reads and writes](#files-the-cli-reads-and-writes)
- [How settings are resolved](#how-settings-are-resolved)
- [What gets uploaded](#what-gets-uploaded)
- [Errors and exit codes](#errors-and-exit-codes)

---

## The big picture

A normal first deployment is three commands:

```bash
nept login      # once per machine: approve the CLI in your browser
nept check      # optional but recommended: will this project deploy? (uploads nothing)
nept deploy     # check → zip → upload → build in the cloud → follow logs → print URL
```

Everything else (`projects`, `ls`, `inspect`, `logs`, `frameworks`, `link`) lets you look at what
you have already deployed or connect a folder to an existing project.

The CLI is a thin client over the Nept HTTP API (`<api-url>/api/v1/...`). It does **not** build your
app on your machine: the build happens on Nept's servers. `nept check` is a *static* analysis of
your source files, so it needs no network for most of its work.

```
nept deploy ─► static check ─► zip the folder ─► upload straight to storage
            ─► POST /deployments ─► poll build logs every 2 s ─► print the URL
```

---

## Conventions that apply to every command

### Global options

| Option | Meaning |
| --- | --- |
| `--json` | Machine-readable output on stdout. Everything meant for people goes to stderr. |
| `--token <token>` | Use this token instead of the saved login. |
| `--api-url <url>` | Nept API to talk to. |
| `-v, --version` | Print the CLI version. |
| `-h, --help` | Help for the CLI or for one command (`nept deploy --help`). |

### Where the token comes from

First match wins:

1. `--token <token>`
2. `NEPT_TOKEN`
3. `NEPT_API_KEY`
4. the login saved by `nept login` for the current API URL

Commands that need an account fail with `unauthorized` ("Not logged in. Run `nept login`…") when none
of these exist. `check`, `frameworks` and `login` work without a token.

### Which API URL is used

1. `--api-url`
2. `NEPT_API_URL`
3. `http://localhost:8000` when `NODE_ENV=development` (or `dev`), otherwise `https://server.nept.cloud`

Plain `http://` is refused unless the host is `localhost`, `127.0.0.1`, `[::1]` or `*.localhost`, so a
token never travels unencrypted. Saved logins are stored **per API URL**: a local dev login never
replaces your production one.

### stdout vs stderr

| Stream | Without `--json` | With `--json` |
| --- | --- | --- |
| stdout | the command's result (tables, log lines) | only JSON: one object, or one object per line (NDJSON) for long-running commands |
| stderr | progress, hints, warnings, errors | the same, except progress is silent; only things a person must act on (like the login link) are still printed |

So `nept deploy --json | jq` always sees clean JSON. Set `NO_COLOR` for plain text.

### Position of options

Global options can go before or after the command: `nept --json check` and `nept check --json` are
the same.

---

## Commands

### `nept login`

Logs the CLI in without ever typing a password in the terminal.

```bash
nept login                    # opens your browser
nept login --no-browser       # print the link only (SSH, containers, CI)
nept login --token <token>    # save a token you created in the dashboard
```

**How it works (device flow, RFC 8628):**

1. The CLI asks the API for a device code (`POST /auth/device`), naming itself `Nept CLI on <your hostname>`.
2. It prints a link and a short code, for example `ABCD-EFGH`. Open the link in a browser where you are
   already signed in to Nept, and check the page shows the **same code** before approving.
3. The CLI opens the browser for you, but only when stdout is a terminal, `--json` is not set, `CI` is
   not set and `--no-browser` was not passed. Otherwise it just waits.
4. It polls `POST /auth/token` every few seconds (the server sets the interval; at least 1 s).
   - still waiting → keeps polling
   - told to slow down → adds 5 s to the interval
   - denied (`access_denied`) → stops with an error
5. On approval it saves a token and prints `✔ Logged in as <email>`.
6. If nobody approves before the code expires, it stops with `expired_token`. Run `nept login` again.

**`--token`:** instead of the device flow, the CLI checks the token with `GET /user` and, if it is
valid, saves it. Use this for tokens made in **Dashboard → CLI tokens**. (In CI you do not need to log
in at all: set `NEPT_TOKEN`.)

**What is saved:** `auth.json` in the [config folder](#files-the-cli-reads-and-writes) with permissions
`0600`, containing the token, its id, the user, and when it was saved. The server stores only a hash of
the token, and tokens expire after 90 days without use.

**`--json` output:** NDJSON. First a `device_code` event, then a `result` line:

```json
{"type":"device_code","user_code":"ABCD-EFGH","verification_uri":"https://…/device","verification_uri_complete":"https://…/device?…","expires_in":600}
{"type":"result","ok":true,"apiUrl":"https://server.nept.cloud","user":{"id":"…","email":"you@example.com","name":null},"tokenExpiresAt":"…"}
```

The link and code are also printed on stderr even with `--json`, because a person has to act on them.
With `--token`, the output is a single object `{ "ok": true, "apiUrl": "…", "user": {…} }`.

---

### `nept logout`

Revokes the saved token on the server, then deletes it from your machine.

1. Looks up the saved login for the current API URL. None → prints `Not logged in.` and exits 0. (If
   `NEPT_TOKEN` or `NEPT_API_KEY` is set it also tells you those are not saved and must be revoked in the dashboard.)
2. Calls `DELETE /tokens/current` with the **saved** token (not with `--token`).
   - An already-expired or revoked token is fine.
   - Any other failure (for example you are offline) prints a warning and continues, so you can still log out locally. Revoke the token in the dashboard if you need to be sure.
3. Always removes the local login. If it was the last one, `auth.json` is deleted.

`--json`: `{ "ok": true, "loggedOut": true, "revoked": true, "apiUrl": "…" }`
(`loggedOut: false` when there was nothing to log out.)

---

### `nept whoami`

Shows which account the CLI is using. Calls `GET /user` with the token from the usual
[token order](#where-the-token-comes-from).

- Human output: the email (or user id) on stdout, and `token "<name>" expires YYYY-MM-DD` on stderr when the token has an expiry.
- `--json`: `{ "user": {…}, "token": {…}, "apiUrl": "…" }`.
- Fails with `unauthorized` if you are not logged in or the token was revoked.

---

### `nept check [dir]`

Answers "will this project deploy?" **without uploading anything.** `dir` defaults to `.`.

```bash
nept check                       # current folder
nept check ./apps/api --strict   # fail on warnings too
nept check --framework Express.js --port 8080
```

**Options:** `--strict` (warnings also fail), `--project <name>` (check against that existing
project's saved settings), plus the [settings options](#settings-options-check-and-deploy).

**What it does, in order:**

1. **Resolve the folder.** Not a directory → error, exit 2.
2. **Load your inputs:** `nept.json`, the `.nept/project.json` link, the flags, and env values
   (`--env-file` first, then `--env KEY=VALUE`, which wins).
3. **Find the existing project** (only when you have a token): the one named by `--project`, else the
   linked one, else a project whose name equals the derived name (`--name` → `nept.json` name → link
   name → folder name, lower-cased and dashed). `--project` pointing at nothing is an error. A stale link
   (project deleted) is noted and ignored. A rejected token is noted and the check continues without
   the project's settings.
4. **Select files** exactly like `deploy` would, see [What gets uploaded](#what-gets-uploaded).
5. **Load the framework catalog** from `GET /frameworks` (no login needed, 8 s timeout). If the
   network is down it uses the last cached copy; if there is none, framework-specific checks are
   skipped and you get the info issue `catalog_unavailable`.
6. **Pick the framework:** `--framework` → `nept.json` → existing project → auto-detection from your files.
7. **Merge settings** (see [How settings are resolved](#how-settings-are-resolved)).
8. **Run the analyzers** for the runtime: static sites need `index.html`; Node/Bun check `package.json`,
   scripts, entry file, listen address/port, import-case mismatches; Python checks requirements and the
   server start; Go/Rust, Java and Ruby have their own checks. Everything is also scanned for secrets,
   env files, oversized uploads and unsupported runtime versions.
9. **Compare env:** variables the code reads versus the ones you provide (flags plus the project's
   saved keys) → `env_not_provided` (info).
10. Print the report and set the exit code.

**Issues.** Each finding has a severity, a stable `code`, a message, usually a `fix`, and sometimes an
`apply` object with the exact settings that fix it.

| Severity | Meaning | Fails the check? |
| --- | --- | --- |
| `error` | The deployment would fail. | Yes |
| `warning` | Probably wrong or risky. | Only with `--strict` |
| `info` | Good to know. | No |

The full list of codes is in [AGENTS.md](../AGENTS.md#issue-codes).

**Human output** looks like this (progress on stderr):

```
Checking /path/to/app

  Framework  Express.js (detected)
  Runtime    22 (.nvmrc)
  Build      npm ci
  Start      node server.js  → port 8080
  Upload     12 files, 40 KB  (not uploaded: .env)

  ✖ port_mismatch  server.js listens on port 3000, but the deployment sends traffic to port 8080.
    fix: Deploy with --port 3000 (or set "port": 3000 in nept.json).

✖ 1 error, 0 warnings. Fix these before deploying.
```

**Exit code:** `0` when there are no errors (and no warnings under `--strict`), `1` otherwise.

**`--json`:** one object with `ok`, `directory`, `settings`, `upload`, `envVars`, `issues` and
`catalog`. The exact shape is in [AGENTS.md](../AGENTS.md#nept-check---json).

---

### `nept deploy [dir]`

Checks, uploads and builds a folder on Nept, then waits for it to finish. `dir` defaults to `.`.

```bash
nept deploy
nept deploy ./site --name marketing-site
nept deploy --env-file .env.production --env FEATURE_X=1
nept deploy -m "fix login redirect" --no-wait
```

**Options:**

| Option | Meaning |
| --- | --- |
| `--project <name>` | Deploy to this existing project. |
| `--force` | Upload even if the check found errors. Usually pointless: the cloud build would fail the same way. |
| `-m, --message <text>` | A message stored with the deployment (shown as its "source" in `nept ls`). |
| `--db` | Give the app a PostgreSQL database as `DATABASE_URL`. Created on the first deploy, reused afterwards. |
| `--no-wait` | Return as soon as the build has started. |
| `--timeout <seconds>` | Stop *following* the build after this long (default 1800). The build itself keeps running. |
| settings options | See [below](#settings-options-check-and-deploy). |

**What it does, in order:**

1. **Requires a login.** No token → `unauthorized` before anything else happens.
2. **Runs the same check as `nept check`.** Warnings and errors are printed (info is not). If there are
   errors and no `--force`, it stops with `check_failed` and **nothing is uploaded**. If the project name
   cannot be derived it asks you to pass `--name`.
3. **Zips the selected files** into a deterministic archive (fixed timestamps, so identical code gives
   an identical SHA-256) and prints its size and a short hash.
4. **Uploads it.** An archive up to the server's `inlineArchiveBytes` (5 MB; sent with `/frameworks`) travels
   inside the request of step 5. A bigger one, or an older server, takes three calls first:
   1. `POST /uploads` with the archive's exact `size` and `sha256` → returns a short-lived signed URL
   2. the CLI sends the zip to that URL (must be `https://`, except localhost; 15 minute limit)
   3. `POST /uploads/:id/complete`
   The server and the build both verify the hash again before unzipping.
5. **Starts the deployment** with `POST /deployments`. Only settings you set *explicitly*
   (flags and `nept.json`) are sent, so the project's saved settings stay in force for the rest. Also
   sent: the runtime version found in your project files, any `--env`/`--env-file` values and your
   `--message`. A new project is created automatically when none exists; its name is the derived name.
6. **Links the folder** by writing `.nept/project.json` (and adding `.nept` to `.gitignore` if the
   folder has one), so the next `nept deploy` / `nept ls` here targets the same project.
7. **Stops here if the site is already online** (`deployment.instant` in the reply): a static site, or the
   first deploy of a simple Node.js app, which runs in a warm container while the build continues.
8. **Follows the build.** Otherwise, unless `--no-wait`, it polls the logs every 2 s, de-duplicating lines, and
   prints each one. It tolerates temporary `logs_unavailable` / 502 / 503 / network errors (up to 20
   in a row), because logs can lag behind a brand-new deployment.
9. **Reports the result:**
   - `succeeded` → `✔ Ready: https://…`, exit 0
   - `failed` (or any other final status) → error `deployment_failed`, exit 1
   - timeout reached first → a yellow note with the `nept logs <id> --follow` command, exit 0 (the build is still running)
   - `--no-wait` → prints the deployment id and the follow command, exit 0

**`--json` output** is NDJSON, one object per line, in this order. The last line is `result` or `error`:

```text
{"type":"check", "ok":true, "settings":{…}, "upload":{…}, "issues":[…]}
{"type":"upload", "id":"…", "bytes":1234, "sha256":"…", "direct":true}
{"type":"deployment", "id":"…", "projectId":"…", "status":"…", "url":"https://…", "project":{…}}
{"type":"log", "timestamp":"…", "level":"info", "message":"…"}      (many)
{"type":"status", "status":"succeeded", "done":true}
{"type":"result", "ok":true, "done":true, "deployment":{…}, "project":{…}}
```

**Secrets:** `.env*` files are never uploaded. Pass secrets with `--env KEY=VALUE` or
`--env-file path`.

---

### `nept db`

PostgreSQL databases. `<name>` can also be the database's id.

| Command | What it does |
| --- | --- |
| `nept db create <name> [--project <name>]` | `POST /databases`. With `--project`, `DATABASE_URL` is saved on that project for its next deploy. |
| `nept db ls` | `GET /databases`. |
| `nept db show <name>` | `GET /databases/:name`: connection URL, size, open connections. |
| `nept db reset-password <name>` | `POST /databases/:name/reset-password`. The old password stops working at once. |
| `nept db rm <name> --yes` | `DELETE /databases/:name`. Without `--yes` it stops with `confirmation_required` (exit 2). |

---

### `nept link [dir]`

Connects a folder to a project that **already exists**. It never creates one (`nept deploy` does that).

```bash
nept link --project my-app
nept link ./api        # uses nept.json's name, or the folder name
```

1. Requires a login.
2. The project to link is `--project`, else `nept.json`'s `name`, else the folder name (slugified).
3. Looks it up with `GET /projects/:name-or-id`. Not found → `not_found` with a hint to pass
   `--project` or run `nept deploy`.
4. Writes `.nept/project.json` (`{ "projectId": "…", "name": "…" }`), a small `README.txt` next to it,
   and adds `.nept` to `.gitignore` when the folder has one.

`--json`: `{ "ok": true, "project": {…}, "previous": {…} | null }`, where `previous` is the link that was replaced.

---

### `nept projects`

Lists your projects (`GET /projects`).

```
NAME        FRAMEWORK   URL                 UPDATED
my-app      Express.js  https://…           3h ago
```

No projects → `No projects yet. Run `nept deploy` in a project folder.` `--json`: `{ "projects": [...] }`.

---

### `nept ls [project]`

Lists a project's deployments, in the order the API returns them. Alias: `nept deployments`.

- `project` is a name or id. Left out, it uses the project linked to the **current directory**
  (`.nept/project.json`).
- Not linked and no argument → it falls back to listing your projects (same as `nept projects`).
- Unknown project → `not_found`.

```
my-app https://…

ID      STATUS     SOURCE         AGE
<id>    succeeded  fix login …    5m ago
```

`SOURCE` is the deployment's commit message, or its branch, or the `--message` you passed.
Status is green (`succeeded`), red (`failed`) or yellow (anything in progress).
`--json`: `{ "project": {…}, "deployments": [...] }`.

---

### `nept inspect <deployment>`

Shows one deployment (`GET /deployments/:id`): id, status, URL, project id, runtime version, source,
creation time and, when known, the build duration.

`--json`: `{ "deployment": {…} }`.

---

### `nept logs <deployment>`

Build logs of one deployment.

| Form | Behavior |
| --- | --- |
| `nept logs <id>` | Fetches the logs **once**, prints each line (with a `HH:MM:SS` stamp; errors red, warnings yellow) to stdout, and `status: <status>` to stderr. |
| `nept logs <id> -f` | **Follows**: polls every 2 s and prints new lines to stdout until the deployment finishes (up to 6 hours). Exits `1` if it did not end as `succeeded`. |

`--json`: without `-f`, `{ "status", "done", "logs": [...] }`. With `-f`, NDJSON `log` and `status`
events ending in `{"type":"result","ok":…,"status":"…"}`.

---

### `nept frameworks`

Lists the frameworks Nept can build, from the API's catalog (`GET /frameworks`, falling back to the
cached copy offline; with neither you get `network_error`).

| Column | Meaning |
| --- | --- |
| NAME | Value to pass to `--framework` / `nept.json` |
| TYPE | `static`, `frontend`, `fullstack` or `backend` |
| PORT | Default port your app must listen on |
| VERSIONS | The first four runtime versions on offer |
| BUILD | Default build command(s) |

`--all` also shows frameworks that cannot be deployed from source yet. `--json`:
`{ "frameworks": [...], "source": "api" | "cache" }`.

### `nept feedback <message...>`

Tells the Nept team what would have helped more. It is meant for AI agents, and people can use it too.
Needs a login (`POST /feedback`).

| Option | Meaning |
| --- | --- |
| `--category <name>` | `docs`, `cli`, `errors`, `missing-feature` or `other` (default) |
| `--rating <1-5>` | How easy Nept was to use, 5 is best |
| `--agent <name>` | Which agent or model is writing |
| `--deployment <id>` | Deployment it is about |
| `--error-code <code>` | Error code it is about, for example `deployment_failed` |

The message is at most 4000 characters (20 messages an hour per account). Keys and tokens are masked, but never
put secrets or user data in it. `--json`: `{"ok":true,"feedback":{"id":"…"}}`. A server that cannot take
feedback yet gives `feedback_unavailable` (exit 1).

---

## Settings options (`check` and `deploy`)

These shape how a project is built and run. Any you leave out are detected or taken from `nept.json`,
the saved project or the framework defaults.

| Option | Meaning |
| --- | --- |
| `--name <name>` | Project name (default: `nept.json` name, or the folder name) |
| `--framework <name>` | A name from `nept frameworks`; detected when omitted |
| `--build-command <cmd>` | A build step. Repeat for several steps, they run in order. |
| `--run-command <cmd>` | Command that starts the app |
| `--output-dir <dir>` | Folder with the built site (frontend frameworks) |
| `--root-dir <dir>` | Folder inside the repo that contains the app (monorepos) |
| `--port <port>` | Port the app listens on, 1 to 65535. **Nept does not set `PORT`.** |
| `--runtime-version <v>` | Runtime version, for example `22` for Node.js 22 |
| `--env <KEY=VALUE>` | Environment variable. Repeatable. |
| `--env-file <path>` | Read variables from a `.env`-style file (comments and `export` are understood) |

An invalid `--port`, an `--env` without `=`, or a missing `--env-file` is a usage error (exit 2).

Your app must listen on `0.0.0.0` and on the project's port (the framework default, or `--port`).
`nept check` catches the usual mistakes.

---

## Files the CLI reads and writes

| File | Where | Purpose |
| --- | --- | --- |
| `auth.json` | `~/.config/nept/` (or `$XDG_CONFIG_HOME/nept`, `%APPDATA%\nept`, or `$NEPT_CONFIG_DIR`) | Saved logins, one per API URL. Mode `0600` in a `0700` folder. |
| `cache/frameworks-*.json` | same config folder | Last framework catalog, used when offline. |
| `nept.json` | your project folder | Settings you commit (see below). |
| `.nept/project.json` | your project folder | Link to the Nept project. Written by `deploy` and `link`. Do not commit. |
| `.neptignore` | any folder of your project | Extra upload exclusions, `.gitignore` syntax. |

The CLI never reads the `.env` of the folder you run it in. It reads only env files you pass with `--env-file`.

### `nept.json`

```json
{
  "name": "my-app",
  "framework": "Express.js",
  "buildCommand": ["npm ci"],
  "runCommand": "node server.js",
  "outputDir": ".",
  "rootDir": ".",
  "port": 8080,
  "version": "22"
}
```

All fields are optional. `buildCommand` may be a string or a list. Wrong types, or invalid JSON, stop
the command with `invalid_config` (exit 2).

---

## How settings are resolved

For each setting, the first value found wins:

1. command-line flag
2. `nept.json`
3. the existing project's saved settings on Nept (only while it uses the **same framework** as this run)
4. the framework's defaults from the catalog

The **framework** itself is chosen as: `--framework` → `nept.json` → existing project → auto-detection.

The **runtime version** is chosen as: `--runtime-version` / `nept.json` (must exist for that framework,
or `unsupported_version` is an error) → the version found in your files (`.nvmrc`, `.node-version`,
`package.json` `engines.node`, `.python-version`, `runtime.txt`, `go.mod`) → the project's saved
version → left to Nept to pick. A version in your files that Nept does not offer is a warning.

---

## What gets uploaded

`check` and `deploy` use the same file selection:

- **Never uploaded:** `.git`, `node_modules`, `.nept`, build caches (`.next`, `.nuxt`, `.svelte-kit`,
  `.turbo`, `__pycache__`, `.venv` and similar), editor folders, `.DS_Store`, **symbolic links**, and
  every `.env*` file except `.env.example`, `.env.sample`, `.env.template` and `.env.dist`.
- **Also skipped:** anything matched by `.gitignore` or `.neptignore` in any folder. A `!pattern` in
  `.neptignore` can bring back something `.gitignore` excludes.
- **Limits and warnings:** more than 20,000 files is an error; over 200 MB before compression and any
  single file over 25 MB are warnings; files that look like credentials (private keys, `.pem`,
  `credentials.json`, an `.npmrc` with a token…) are warned about because they *would* be uploaded.

---

## Errors and exit codes

| Exit | Meaning |
| --- | --- |
| `0` | Success (for `check`: no errors) |
| `1` | Failure: the check found errors, the deployment failed, the API returned an error |
| `2` | Bad usage or config: unknown flag, invalid `nept.json`, missing folder, bad `--port` |

Without `--json`, an error prints `Error: <message>` on stderr (plus a `Run nept login` hint for
`unauthorized`; set `NEPT_DEBUG=1` for a stack trace). With `--json`, stdout gets one line:

```json
{"type":"error","error":{"code":"unauthorized","message":"Not logged in. Run `nept login` (or set NEPT_TOKEN).","details":null}}
```

Common codes: `unauthorized`, `check_failed`, `deployment_failed`, `upload_failed`,
`insecure_upload_url`, `insecure_api_url`, `not_found`, `invalid_config`, `invalid_argument`,
`too_many_files`, `rate_limited`, `network_error`, `access_denied` and `expired_token` (login).

## Environment variables

| Variable | Meaning |
| --- | --- |
| `NEPT_TOKEN` / `NEPT_API_KEY` | Token to use instead of the saved login (CI) |
| `NEPT_API_URL` | API to talk to |
| `NODE_ENV` | `development` or `dev` switches the default API to `http://localhost:8000` |
| `NEPT_CONFIG_DIR` | Where `auth.json` and the cache live |
| `NO_COLOR` | Plain output |
| `NEPT_DEBUG` | Print stack traces on errors |
| `CI` | Stops `nept login` from opening a browser |
