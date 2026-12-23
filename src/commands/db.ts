import type { Command } from "commander";
import { CliError } from "../api.ts";
import { color, formatBytes, table } from "../output.ts";
import { context } from "./shared.ts";

/** `nept db`: PostgreSQL databases on Nept. */

type ApiDatabase = { id: string; name: string; type: string; projectId: string | null };
type Connection = {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  /** Reachable from apps deployed on Nept. */
  connectionString: string;
  /** Reachable from anywhere, when the server allows it. */
  externalConnectionString: string | null;
};

const path = (name: string) => `/databases/${encodeURIComponent(name)}`;

function printConnection(connection: Connection) {
  const rows: string[][] = [["From apps on Nept", connection.connectionString]];
  if (connection.externalConnectionString) rows.push(["From anywhere", connection.externalConnectionString]);
  process.stderr.write(`${table(rows.map(([label, value]) => [`  ${color.dim(label!)}`, value!]))}\n`);
}

export async function createDb(name: string, flags: { project?: string }, cmd: Command) {
  const { client, out } = await context(cmd);
  const data = await client.request<{ database: ApiDatabase; connection: Connection }>("POST", "/databases", { name, project: flags.project });
  out.result({ ok: true, ...data }, () => {
    out.info(`${color.green("✔")} Created PostgreSQL database ${color.bold(data.database.name)}`);
    printConnection(data.connection);
    if (flags.project) out.info(color.dim(`DATABASE_URL is set for ${flags.project} from its next deploy.`));
  });
}

export async function listDbs(_flags: unknown, cmd: Command) {
  const { client, out } = await context(cmd);
  const data = await client.request<{ databases: ApiDatabase[] }>("GET", "/databases");
  out.result(data, () => {
    if (data.databases.length === 0) out.info("No databases yet. Create one with `nept db create <name>`, or deploy with `nept deploy --db`.");
    else process.stderr.write(`${table(data.databases.map((d) => [d.name, d.type, color.dim(d.id)]))}\n`);
  });
}

export async function showDb(name: string, _flags: unknown, cmd: Command) {
  const { client, out } = await context(cmd);
  const data = await client.request<{ database: ApiDatabase; connection: Connection; stats: { sizeBytes: number; connections: number } | null }>("GET", path(name));
  out.result(data, () => {
    out.info(`${color.bold(data.database.name)}  ${data.database.type}${data.stats ? color.dim(`  ${formatBytes(data.stats.sizeBytes)}, ${data.stats.connections} open connections`) : ""}`);
    printConnection(data.connection);
  });
}

export async function resetDbPassword(name: string, _flags: unknown, cmd: Command) {
  const { client, out } = await context(cmd);
  const data = await client.request<{ database: ApiDatabase; connection: Connection }>("POST", `${path(name)}/reset-password`, {});
  out.result({ ok: true, ...data }, () => {
    out.info(`${color.green("✔")} New password for ${color.bold(data.database.name)}. The old one no longer works.`);
    printConnection(data.connection);
    if (data.database.projectId) out.info(color.yellow("Deploy its project again so the app gets the new DATABASE_URL."));
  });
}

export async function removeDb(name: string, flags: { yes?: boolean }, cmd: Command) {
  const { client, out } = await context(cmd);
  client.requireToken();
  if (!flags.yes) {
    throw new CliError(`This deletes "${name}" and all its data for good. Run it again with --yes to confirm.`, "confirmation_required", undefined, 2);
  }
  const data = await client.request<{ database: ApiDatabase }>("DELETE", path(name));
  out.result({ ok: true, deleted: true, database: data.database }, () => out.info(`${color.green("✔")} Deleted ${color.bold(data.database.name)}`));
}
