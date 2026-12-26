import type { Command } from "commander";
import { open, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { CliError, USER_AGENT, type Client } from "../api.ts";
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
    throw new CliError(`This deletes "${name}", all its data and its backups for good. Run it again with --yes to confirm.`, "confirmation_required", undefined, 2);
  }
  const data = await client.request<{ database: ApiDatabase }>("DELETE", path(name));
  out.result({ ok: true, deleted: true, database: data.database }, () => out.info(`${color.green("✔")} Deleted ${color.bold(data.database.name)}`));
}

type Backup = {
  id: string;
  name: string | null;
  status: "running" | "ready" | "failed" | "restoring";
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  restoredAt: string | null;
};

const backupPath = (name: string, backup: string) => `${path(name)}/backups/${encodeURIComponent(backup)}`;
/** The engine gives up after an hour. */
const WAIT_MS = 65 * 60_000;

function requireYes(client: Client, yes: boolean | undefined, warning: string) {
  client.requireToken();
  if (!yes) throw new CliError(`${warning} Run it again with --yes to confirm.`, "confirmation_required", undefined, 2);
}

/** Polls until the backup's status is no longer `busy`. */
async function waitForBackup(client: Client, name: string, id: string, busy: Backup["status"]): Promise<Backup> {
  const deadline = Date.now() + WAIT_MS;
  let failures = 0;
  while (Date.now() < deadline) {
    try {
      const { backups } = await client.request<{ backups: Backup[] }>("GET", `${path(name)}/backups`);
      failures = 0;
      const backup = backups.find((b) => b.id === id);
      if (!backup) throw new CliError("The backup was deleted.", "not_found");
      if (backup.status !== busy) return backup;
    } catch (error) {
      if (!(error instanceof CliError && ["network_error", "http_502", "http_503", "http_504"].includes(error.code) && ++failures < 20)) throw error;
    }
    await Bun.sleep(1_500);
  }
  throw new CliError(`Still not finished. Check with \`nept db backups ${name}\`.`, "timeout", { backupId: id });
}

export async function backupDb(name: string, flags: { label?: string }, cmd: Command) {
  const { client, out } = await context(cmd);
  const started = await client.request<{ backup: Backup }>("POST", `${path(name)}/backups`, { name: flags.label });
  out.info(color.dim(`Backing up ${name}…`));
  const backup = await waitForBackup(client, name, started.backup.id, "running");
  if (backup.status === "failed") throw new CliError(backup.error ?? "The backup failed.", "backup_failed", { backupId: backup.id });
  out.result({ ok: true, backup }, () => {
    out.info(`${color.green("✔")} Backup ready${backup.sizeBytes === null ? "" : ` (${formatBytes(backup.sizeBytes)})`}`);
    out.info(color.dim(`Restore it with: nept db restore ${name} ${backup.id}`));
  });
}

export async function listDbBackups(name: string, _flags: unknown, cmd: Command) {
  const { client, out } = await context(cmd);
  const data = await client.request<{ backups: Backup[]; limit: number }>("GET", `${path(name)}/backups`);
  out.result(data, () => {
    if (data.backups.length === 0) return out.info(`No backups yet. Make one with \`nept db backup ${name}\`.`);
    const rows = data.backups.map((b) => [b.id, new Date(b.createdAt).toLocaleString(), b.status, b.sizeBytes === null ? "" : formatBytes(b.sizeBytes), b.name ?? ""]);
    process.stderr.write(`${table(rows)}\n`);
  });
}

export async function restoreDb(name: string, id: string, flags: { yes?: boolean }, cmd: Command) {
  const { client, out } = await context(cmd);
  requireYes(client, flags.yes, `This replaces everything in "${name}" with the backup. Changes made since then are lost.`);
  await client.request("POST", `${backupPath(name, id)}/restore`, {});
  out.info(color.dim(`Restoring ${name}…`));
  const backup = await waitForBackup(client, name, id, "restoring");
  if (backup.error) throw new CliError(backup.error, "restore_failed", { backupId: id });
  out.result({ ok: true, restored: true, backup }, () => out.info(`${color.green("✔")} Restored ${color.bold(name)}. The connection string is the same.`));
}

export async function downloadDbBackup(name: string, id: string, flags: { output?: string }, cmd: Command) {
  const { client, out } = await context(cmd);
  const token = client.requireToken();
  const file = resolve(flags.output ?? `${name}-${id}.dump`);
  let response: Response;
  try {
    response = await fetch(`${client.apiUrl}/api/v1${backupPath(name, id)}/download`, {
      headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(WAIT_MS),
    });
  } catch (error: any) {
    throw new CliError(`Could not reach ${client.apiUrl}: ${error?.message || error}`, "network_error");
  }
  if (!response.ok || !response.body) {
    const error = ((await response.json().catch(() => null)) as any)?.error;
    throw new CliError(error?.message || `The download failed with HTTP ${response.status}`, error?.code || `http_${response.status}`);
  }
  // "wx": never overwrite. 0600: the file holds all of the database's data.
  const handle = await open(file, "wx", 0o600).catch((error) => {
    throw error?.code === "EEXIST" ? new CliError(`${file} already exists. Choose another name with --output.`, "file_exists") : error;
  });
  let bytes = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      await handle.writeFile(chunk);
      bytes += chunk.length;
    }
    const expected = Number(response.headers.get("content-length") ?? bytes);
    if (bytes !== expected) throw new Error(`got ${bytes} of ${expected} bytes`);
  } catch (error: any) {
    await handle.close();
    await rm(file, { force: true });
    throw new CliError(`The download was interrupted: ${error?.message || error}`, "network_error");
  }
  await handle.close();
  out.result({ ok: true, file, bytes }, () => out.info(`${color.green("✔")} Saved ${file} (${formatBytes(bytes)})`));
}

export async function removeDbBackup(name: string, id: string, flags: { yes?: boolean }, cmd: Command) {
  const { client, out } = await context(cmd);
  requireYes(client, flags.yes, "This deletes the backup for good.");
  const data = await client.request<{ backup: Backup }>("DELETE", backupPath(name, id));
  out.result({ ok: true, deleted: true, backup: data.backup }, () => out.info(`${color.green("✔")} Deleted the backup`));
}
