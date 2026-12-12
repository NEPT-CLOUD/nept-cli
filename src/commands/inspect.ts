import type { Command } from "commander";
import { CliError } from "../api.ts";
import { loadCatalog } from "../catalog.ts";
import { color, table } from "../output.ts";
import { readLink } from "../project.ts";
import { context, followLogs, formatLogLine, getProject, type ApiDeployment, type ApiProject } from "./shared.ts";

const statusColor = (status: string) =>
  status === "succeeded" ? color.green(status) : status === "failed" ? color.red(status) : color.yellow(status);

const ago = (iso?: string) => {
  if (!iso) return "";
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 90) return `${Math.round(seconds)}s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 129600) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
};

export async function projects(_options: unknown, cmd: Command) {
  const { out, client } = await context(cmd);
  const data = await client.request<{ projects: ApiProject[] }>("GET", "/projects");
  out.result(data, () => {
    if (data.projects.length === 0) return out.info("No projects yet. Run `nept deploy` in a project folder.");
    const rows = [["NAME", "FRAMEWORK", "URL", "UPDATED"].map((h) => color.dim(h))];
    for (const p of data.projects) rows.push([p.name, p.framework ?? "", p.url ?? "", ago(p.updatedAt)]);
    process.stdout.write(table(rows) + "\n");
  });
}

/** `nept ls [project]`: deployments of a project (the linked one by default). */
export async function list(projectArg: string | undefined, _options: unknown, cmd: Command) {
  const ctx = await context(cmd);
  const { out, client } = ctx;
  const ref = projectArg ?? (await readLink(process.cwd()))?.projectId;
  if (!ref) return projects(undefined, cmd);

  const project = await getProject(client, ref);
  if (!project) throw new CliError(`Project "${ref}" not found.`, "not_found");
  const data = await client.request<{ deployments: ApiDeployment[] }>("GET", `/projects/${project.id}/deployments`);
  out.result({ project, deployments: data.deployments }, () => {
    out.info(`${color.bold(project.name)} ${project.url ? color.cyan(project.url) : ""}\n`);
    if (data.deployments.length === 0) return out.info("No deployments yet.");
    const rows = [["ID", "STATUS", "SOURCE", "AGE"].map((h) => color.dim(h))];
    for (const d of data.deployments) {
      rows.push([d.id, statusColor(d.status), d.commitMessage ?? d.branch ?? "", ago(d.createdAt)]);
    }
    process.stdout.write(table(rows) + "\n");
  });
}

export async function inspect(id: string, _options: unknown, cmd: Command) {
  const { out, client } = await context(cmd);
  const { deployment } = await client.request<{ deployment: ApiDeployment }>("GET", `/deployments/${encodeURIComponent(id)}`);
  out.result({ deployment }, () => {
    const rows: [string, string][] = [
      ["id", deployment.id],
      ["status", statusColor(deployment.status)],
      ["url", deployment.url ?? ""],
      ["project", deployment.projectId],
      ["runtime", deployment.runtimeVersion ?? ""],
      ["source", deployment.commitMessage ?? deployment.branch ?? ""],
      ["created", deployment.createdAt ?? ""],
    ];
    if (deployment.durationMs) rows.push(["duration", `${Math.round(deployment.durationMs / 1000)}s`]);
    for (const [k, v] of rows) process.stdout.write(`${color.dim(k.padEnd(9))} ${v}\n`);
  });
}

export async function logs(id: string, options: { follow?: boolean }, cmd: Command) {
  const ctx = await context(cmd);
  const { out, client } = ctx;
  if (options.follow) {
    // Logs go to stdout here: they are the command's output.
    const status = await followLogs(ctx, id, { stream: "stdout", timeoutMs: 6 * 60 * 60_000 });
    out.event({ type: "result", ok: status === "succeeded", status });
    if (status && status !== "succeeded") process.exitCode = 1;
    return;
  }
  const data = await client.request<{ status: string; done: boolean; logs: { timestamp: string; level: string; message: string }[] }>(
    "GET",
    `/deployments/${encodeURIComponent(id)}/logs`,
  );
  out.result(data, () => {
    for (const log of data.logs) process.stdout.write(formatLogLine(log) + "\n");
    out.info(color.dim(`status: ${data.status}`));
  });
}

export async function frameworks(options: { all?: boolean }, cmd: Command) {
  const { out, client } = await context(cmd);
  const catalog = await loadCatalog(client);
  if (!catalog) throw new CliError("Could not load the framework list (offline, and nothing cached yet).", "network_error");
  const list = options.all ? catalog.frameworks : catalog.frameworks.filter((f) => f.supported);
  out.result({ frameworks: list, source: catalog.source }, () => {
    const rows = [["NAME", "TYPE", "PORT", "VERSIONS", "BUILD"].map((h) => color.dim(h))];
    for (const f of list) {
      rows.push([f.name, f.stackType, String(f.defaultPort), f.versions.slice(0, 4).join(", "), f.buildCommand.join(" && ")]);
    }
    process.stdout.write(table(rows) + "\n");
  });
}
