# nept CLI

Deploy web apps to [Nept](https://nept.cloud) from your terminal, Vercel-style:

```bash
nept login          # approve the CLI in your browser (no password in the terminal)
nept check          # will this project deploy? (nothing is uploaded)
nept deploy         # check → upload → build → follow the logs → URL
```

## Install

```bash
curl -fsSL https://github.com/NEPT-CLOUD/nept-cli/releases/latest/download/install.sh | sh
```

This installs the newest release into `~/.local/bin` after checking its checksum. nept then keeps
itself up to date: when a new release is out, it updates itself in the background and tells you once.
`nept update` updates right away; `NEPT_NO_UPDATE=1` turns automatic updates off.

## Install (from this repo)

```bash
bun install
bun link            # puts `nept` on your PATH (runs ./index.ts with Bun)
```

Or run it in place: `./index.ts <command>`.

### Standalone binaries

Each GitHub release has a single-file `nept` for macOS (Apple Silicon, Intel), Linux (x64, ARM64,
glibc or musl/Alpine), Windows (x64, ARM64) and FreeBSD (x64). The Bun runtime is built in, so
there is nothing else to install. Use the `-baseline` builds on x64 CPUs without AVX2, from before 2013.
On Alpine, first run `apk add libgcc libstdc++`. Check downloads against `checksums.txt`.

`bun scripts/build.ts [v1.2.3]` builds all of them into `dist/release`. Pushing a `v*` tag runs
`.github/workflows/release.yml`, which tests on six OS/CPU runners, runs every binary, and
publishes the release.

Or build a standalone binary that does not need Bun (about 60 MB; build it on each OS you ship to,
or add `--target`, e.g. `--target=bun-linux-x64`):

```bash
bun run compile     # writes dist/nept
```

The CLI never reads the `.env` or `bunfig.toml` of the folder you run it in: Bun's automatic loading
of both is turned off (in the shebang, and in the compiled binary). A project's `bunfig.toml` could
otherwise run the project's code inside the CLI, next to your token. The CLI reads only the env files
you pass with `--env-file`.

## Commands

| Command | What it does |
| --- | --- |
| `nept login` | Device login: shows a code, opens `nept.cloud/device`, saves a token once you approve. `--no-browser` prints the link only. `nept login --token <t>` saves a token made in the dashboard. |
| `nept logout` | Revokes the saved token on the server and deletes it locally. |
| `nept whoami` | The account you are logged in as. |
| `nept check [dir]` | Checks a project without uploading it. `--strict` fails on warnings. |
| `nept deploy [dir]` | Runs the check, uploads the folder, starts the build and follows the logs. `--force` deploys despite errors. `--no-wait` returns once the build starts. |
| `nept deploy --db` | The same, and gives the app a PostgreSQL database as `DATABASE_URL`. The first deploy creates it; later ones reuse it. |
| `nept db create <name>` | Creates a PostgreSQL database and prints its URL. `--project <name>` sets `DATABASE_URL` on that project. |
| `nept db ls`, `nept db show <name>` | Your databases; one database's URL and size. |
| `nept db reset-password <name>` | Replaces the password. Deploy the linked project again so the app gets it. |
| `nept db rm <name> --yes` | Deletes the database and all its data. |
| `nept link [dir]` | Links a folder to an existing project (`.nept/project.json`). `nept deploy` does this for you. |
| `nept projects` | Your projects. |
| `nept ls [project]` | Deployments of a project (the linked one by default). |
| `nept inspect <id>` | One deployment. |
| `nept logs <id>` | Build logs; `-f` follows until the build ends. |
| `nept frameworks` | Frameworks Nept can build, with their default commands, ports and versions. |
| `nept feedback "<message>"` | Tells the Nept team what would have helped more (made for AI agents). `--category`, `--rating 1-5`, `--agent`, `--deployment`, `--error-code`. |

Global options: `--json`, `--token <token>`, `--api-url <url>`.

For a step-by-step explanation of every command, see [docs/commands.md](docs/commands.md).

Settings options for `check` and `deploy`: `--name`, `--framework`, `--build-command` (repeatable),
`--run-command`, `--output-dir`, `--root-dir`, `--port`, `--runtime-version`, `--env KEY=VALUE`
(repeatable), `--env-file <path>`.

## Project settings: `nept.json`

Commit a `nept.json` to pin settings (flags win over it; it wins over the project's saved
settings, which win over framework defaults):

```json
{
  "name": "my-app",
  "framework": "Express.js",
  "buildCommand": ["npm ci"],
  "runCommand": "node server.js",
  "port": 8080,
  "rootDir": ".",
  "version": "22"
}
```

`.neptignore` works like `.gitignore` (and `!pattern` can re-include something `.gitignore`
excludes). `node_modules`, `.git`, build caches and `.env*` files are never uploaded; pass
secrets with `--env` / `--env-file` instead.

The runtime version comes from `--runtime-version`, `nept.json`, then the project files
(`.nvmrc`, `.node-version`, `engines.node`, `.python-version`, `runtime.txt`, `go.mod`), so
the build does not have to guess.

**Nept does not set `PORT`.** Your app must listen on `0.0.0.0` and on the project's port
(the framework default, or `--port`). `nept check` catches the usual mistakes.

## Environment

| Variable | Meaning |
| --- | --- |
| `NEPT_TOKEN` | Token to use instead of the saved login (CI). `NEPT_API_KEY` also works. |
| `NEPT_API_URL` | API to talk to. Default: `https://server.nept.cloud`, or `http://localhost:8000` (the local Tilt engine) when `NODE_ENV=development`. |
| `NODE_ENV` | `development` (or `dev`) switches the default API to `http://localhost:8000`. |
| `NEPT_CONFIG_DIR` | Where `auth.json` lives (default `~/.config/nept`, `%APPDATA%\nept` on Windows). |
| `NO_COLOR` | Plain output. |
| `NEPT_DEBUG` | Print stack traces on errors. |

## Security

- Login is the OAuth 2.0 device flow: you approve the CLI on the website where you are already
  signed in. The CLI never sees your password.
- Each login gets its own token. The server stores only its SHA-256 hash; tokens expire after 90
  days without use and can be revoked from **Dashboard → CLI tokens** or with `nept logout`.
- The token is saved in `auth.json` with `0600` permissions, separately per API URL.
- Plain `http://` API URLs are refused, except for `localhost`.
- A small archive travels inside the deploy request. A bigger one goes straight to storage through a
  short-lived signed URL bound to its exact size; the server re-hashes it and the build verifies the
  SHA-256 again before unzipping.

## For AI agents and scripts

See [AGENTS.md](AGENTS.md): `--json` output, issue codes, exit codes.

## Development

```bash
bun test            # unit tests (no network)
bun run typecheck
```

The end-to-end test lives in the engine repo: start `tilt up` in `nept-engine-v2-bun` and click
▶ on the **cli-e2e** resource (or run `bun ./tests/cli-e2e/run.ts` there).
