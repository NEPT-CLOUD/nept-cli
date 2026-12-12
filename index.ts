#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// Bun would otherwise read files from whatever folder you run `nept` in:
//   --no-env-file      its .env (your project's secrets, ...). The CLI only reads env files you pass with --env-file.
//   --config=/dev/null its bunfig.toml, whose `preload` would run the project's code inside the CLI (next to your token).
import { main } from "./src/cli.ts";

await main(process.argv);
