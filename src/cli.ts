import { Command, CommanderError } from "commander";
import { CliError } from "./api.ts";
import { defaultApiUrl, VERSION } from "./config.ts";
import { color } from "./output.ts";
import { login, logout, whoami } from "./commands/auth.ts";
import { check } from "./commands/check.ts";
import { backupDb, createDb, downloadDbBackup, listDbBackups, listDbs, removeDb, removeDbBackup, resetDbPassword, restoreDb, showDb } from "./commands/db.ts";
import { deploy, link } from "./commands/deploy.ts";
import { frameworks, inspect, list, logs, projects } from "./commands/inspect.ts";
import { addSettingsOptions } from "./commands/shared.ts";
import { update } from "./commands/update.ts";
import { AUTO_UPDATE_COMMAND, beforeCommand, runBackgroundUpdate } from "./update.ts";

export function buildProgram() {
  const program = new Command()
    .name("nept")
    .description("Deploy web apps to Nept from your terminal.")
    .version(VERSION, "-v, --version")
    .option("--json", "machine-readable output on stdout (for scripts and AI agents)")
    .option("--token <token>", "use this token instead of the saved login (or set NEPT_TOKEN)")
    .option("--api-url <url>", `Nept API to talk to (or set NEPT_API_URL; default ${defaultApiUrl()}; NODE_ENV=development uses http://localhost:8000)`)
    .showHelpAfterError()
    .configureOutput({ outputError: (text, write) => write(color.red(text)) })
    // Before any .command(): subcommands copy this, so their usage errors reach main() too.
    .exitOverride();

  program
    .command("login")
    .description("log in through the browser (device code); --token saves a dashboard token instead")
    .option("--no-browser", "print the link instead of opening the browser")
    .action(login);

  program.command("logout").description("revoke and forget the saved login").action(logout);
  program.command("whoami").description("show the logged-in account").action(whoami);

  addSettingsOptions(
    program
      .command("check")
      .argument("[dir]", "project folder", ".")
      .description("check that a project can be deployed, without uploading anything")
      .option("--project <name>", "check against this project's settings")
      .option("--strict", "fail on warnings too"),
  ).action(check);

  addSettingsOptions(
    program
      .command("deploy")
      .argument("[dir]", "project folder", ".")
      .description("check, upload and deploy a project folder")
      .option("--project <name>", "deploy to this existing project")
      .option("--db", "give the app a PostgreSQL database (created on first use) as DATABASE_URL")
      .option("--force", "deploy even if the check finds errors")
      .option("-m, --message <text>", "deployment message")
      .option("--no-wait", "return once the build has started")
      .option("--timeout <seconds>", "stop following the build after this long (default 1800)"),
  ).action(deploy);

  program
    .command("link")
    .argument("[dir]", "project folder", ".")
    .description("link a folder to an existing project")
    .option("--project <name>", "project name or id")
    .action(link);

  program.command("projects").description("list your projects").action(projects);
  program
    .command("ls")
    .alias("deployments")
    .argument("[project]", "project name or id (default: the linked project)")
    .description("list a project's deployments")
    .action(list);
  program.command("inspect").argument("<deployment>", "deployment id").description("show a deployment").action(inspect);
  program
    .command("logs")
    .argument("<deployment>", "deployment id")
    .option("-f, --follow", "keep printing new lines until the build finishes")
    .description("show a deployment's build logs")
    .action(logs);
  const db = program.command("db").description("create and manage PostgreSQL databases");
  db.command("create")
    .argument("<name>", "database name (lowercase letters, digits, dashes)")
    .option("--project <name>", "set DATABASE_URL on this project")
    .description("create a database and print its connection string")
    .action(createDb);
  db.command("ls").alias("list").description("list your databases").action(listDbs);
  db.command("show").argument("<name>", "database name or id").description("show a database's connection string and size").action(showDb);
  db.command("reset-password").argument("<name>", "database name or id").description("replace the password").action(resetDbPassword);
  db.command("backup")
    .argument("<name>", "database name or id")
    .option("--label <text>", "a name for the backup")
    .description("make a backup and wait until it is ready")
    .action(backupDb);
  db.command("backups").argument("<name>", "database name or id").description("list a database's backups").action(listDbBackups);
  db.command("restore")
    .argument("<name>", "database name or id")
    .argument("<backup>", "backup id (see `nept db backups`)")
    .option("--yes", "confirm: everything now in the database is replaced")
    .description("replace a database's contents with a backup")
    .action(restoreDb);
  db.command("download")
    .argument("<name>", "database name or id")
    .argument("<backup>", "backup id (see `nept db backups`)")
    .option("-o, --output <file>", "where to save it (default: <name>-<backup id>.dump)")
    .description("save a backup to a file (PostgreSQL custom format, for pg_restore)")
    .action(downloadDbBackup);
  db.command("rm-backup")
    .argument("<name>", "database name or id")
    .argument("<backup>", "backup id (see `nept db backups`)")
    .option("--yes", "confirm: the backup cannot be recovered")
    .description("delete a backup")
    .action(removeDbBackup);
  db.command("rm")
    .argument("<name>", "database name or id")
    .option("--yes", "confirm: the data cannot be recovered")
    .description("delete a database, all its data and its backups")
    .action(removeDb);

  program
    .command("frameworks")
    .option("--all", "include frameworks that cannot be deployed yet")
    .description("list the frameworks Nept can build")
    .action(frameworks);
  program
    .command("update")
    .option("--check", "only report whether a newer version exists")
    .description("update nept to the newest release now (release builds also update themselves in the background; NEPT_NO_UPDATE=1 turns that off)")
    .action(update);

  return program;
}

/** Runs the CLI. Errors become `Error: …` on stderr, or a JSON error line with --json. */
export async function main(argv: string[]) {
  if (argv[2] === AUTO_UPDATE_COMMAND) return runBackgroundUpdate();
  const json = argv.includes("--json");
  const updated = await beforeCommand(argv);
  if (updated && !json) process.stderr.write(color.dim(updated) + "\n");
  const program = buildProgram();
  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      // --help, --version and usage errors: commander already printed the message (and help) on stderr.
      if (error.exitCode === 0) return;
      if (json) {
        const message = error.message.replace(/^error:\s*/i, "");
        process.stdout.write(
          JSON.stringify({ type: "error", error: { code: "usage_error", message: `${message}. Run \`nept --help\` (or \`nept <command> --help\`).` } }) + "\n",
        );
      }
      process.exitCode = 2;
      return;
    }
    const cliError =
      error instanceof CliError ? error : new CliError((error as Error)?.message || String(error), "internal_error");
    if (json) {
      process.stdout.write(
        JSON.stringify({ type: "error", error: { code: cliError.code, message: cliError.message, details: cliError.details } }) + "\n",
      );
    } else {
      process.stderr.write(`${color.red("Error:")} ${cliError.message}\n`);
      if (cliError.code === "unauthorized") process.stderr.write(color.dim("Run `nept login` (or set NEPT_TOKEN).\n"));
      if (process.env.NEPT_DEBUG && error instanceof Error && error.stack) process.stderr.write(color.dim(error.stack) + "\n");
    }
    process.exitCode = cliError.exitCode;
  }
}
