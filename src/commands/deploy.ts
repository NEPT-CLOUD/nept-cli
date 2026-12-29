import type { Command } from "commander";
import { CliError, type Client } from "../api.ts";
import { createArchive } from "../pack.ts";
import { color, formatBytes } from "../output.ts";
import { defaultProjectName, readLink, readNeptJson, writeLink } from "../project.ts";
import { prepareCheck, printIssues, printSettings, summarize } from "./check.ts";
import {
  context,
  followLogs,
  getProject,
  projectDir,
  type ApiDeployment,
  type ApiProject,
  type Context,
  type SettingsFlags,
} from "./shared.ts";
import { FEEDBACK_HINT } from "./feedback.ts";

export type UploadTarget = { url: string; method: string; headers?: Record<string, string>; direct: boolean; requiresAuth?: boolean };

export async function sendArchive(client: Client, target: UploadTarget, zip: Uint8Array) {
  // An upload that streams through the engine goes to the engine this CLI is already talking to.
  // The engine only knows its own public URL (ENGINE_URL, which defaults to production), so a local
  // engine would otherwise send us to production, which 404s on an upload it has never seen. This
  // also keeps the bearer token from being sent to any host other than the API.
  const given = new URL(target.url);
  const url = target.direct ? given : new URL(`${given.pathname}${given.search}`, `${client.apiUrl}/`);
  target = { ...target, url: url.toString() };
  // Source code never travels over plain HTTP, except to this machine (local development).
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !local) {
    throw new CliError(`Refusing to upload to ${url.origin}: the upload URL must use https://.`, "insecure_upload_url");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(target.headers ?? {})) {
    if (key.toLowerCase() !== "content-length") headers[key] = value; // fetch sets it from the body
  }
  if (target.requiresAuth) headers.authorization = `Bearer ${client.requireToken()}`;
  let response: Response;
  try {
    response = await fetch(target.url, { method: target.method, headers, body: zip, signal: AbortSignal.timeout(15 * 60_000) });
  } catch (error: any) {
    throw new CliError(`Upload failed: ${error?.message || error}`, "upload_failed");
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 500);
    // Origin + path only: the query string of a signed URL is a credential.
    const where = `${target.method} ${url.origin}${url.pathname}`;
    const detail = text.trim() ? `\n${text.trim().slice(0, 300)}` : "";
    throw new CliError(`Upload failed with HTTP ${response.status} (${where}).${detail}`, "upload_failed", {
      status: response.status,
      url: `${url.origin}${url.pathname}`,
      body: text,
    });
  }
}

async function uploadArchive({ client, out }: Context, archive: { zip: Uint8Array; size: number; sha256: string }) {
  const { upload, target } = await client.request<{ upload: { id: string }; target: UploadTarget }>("POST", "/uploads", {
    size: archive.size,
    sha256: archive.sha256,
  });
  await sendArchive(client, target, archive.zip);
  await client.request("POST", `/uploads/${upload.id}/complete`, {});
  out.event({ type: "upload", id: upload.id, bytes: archive.size, sha256: archive.sha256, direct: target.direct });
  return upload.id;
}

type DeployFlags = SettingsFlags & {
  project?: string;
  force?: boolean;
  db?: boolean;
  wait: boolean;
  timeout?: string;
  message?: string;
};

/**
 * `nept deploy`: check → zip → upload straight to storage → build → follow logs.
 * With --json, prints one JSON object per line (NDJSON); the last line has
 * "type": "result" (or "type": "error").
 */
export async function deploy(dirArg: string | undefined, flags: DeployFlags, cmd: Command) {
  const ctx = await context(cmd);
  const { out, client } = ctx;
  client.requireToken();

  // 1. Check the project before spending an upload and a cloud build on it.
  const prepared = await prepareCheck(ctx, dirArg, flags);
  const { report, dir, neptJson, link, flagSettings, env, name } = prepared;
  const project: ApiProject | null = prepared.project;

  if (prepared.linkStale && link) {
    out.notice(color.yellow(`The linked project (${link.name}) no longer exists; deploying to "${name}" instead.`));
  }
  if (!name) throw new CliError("Could not derive a project name. Pass --name.", "invalid_argument", undefined, 2);

  out.event({ type: "check", ok: report.ok, settings: report.settings, upload: report.upload, issues: report.issues });
  if (!out.json) {
    out.info(`${color.bold("Deploying")} ${dir} ${color.dim("→")} ${color.bold(name)}${project ? "" : color.dim(" (new project)")}\n`);
    printSettings(report);
  }
  const { errors, text } = summarize(report.issues);
  if (!out.json && report.issues.some((i) => i.severity !== "info")) {
    process.stderr.write("\n");
    printIssues(report.issues.filter((i) => i.severity !== "info"));
  }
  if (errors > 0 && !flags.force) {
    throw new CliError(`The check found ${text}; nothing was uploaded. Fix them (see \`nept check\`), or pass --force.`, "check_failed", {
      issues: report.issues,
    });
  }

  if (flags.db && !prepared.features.databases) {
    throw new CliError("This Nept server does not offer databases.", "databases_unavailable");
  }

  // 2. Zip and upload. A small archive travels inside the deploy request, which saves three round
  //    trips. A bigger one goes straight to storage with a short-lived signed URL.
  const archive = await createArchive(dir, prepared.selection.files);
  out.info(`\n${color.dim("Uploading")} ${formatBytes(archive.size)} ${color.dim(`(sha256 ${archive.sha256.slice(0, 12)}…)`)}`);
  const inline = archive.size <= (prepared.features.inlineArchiveBytes ?? 0);
  const source = inline ? { archive: Buffer.from(archive.zip).toString("base64") } : { uploadId: await uploadArchive(ctx, archive) };
  if (inline) out.event({ type: "upload", id: null, bytes: archive.size, sha256: archive.sha256, direct: false });

  // 3. Start the deployment. Only explicit settings are sent; the engine keeps the
  //    project's own settings for everything else. The runtime version found in
  //    the project files is sent so the build does not have to guess.
  const explicit = { ...neptJson, ...Object.fromEntries(Object.entries(flagSettings).filter(([, v]) => v !== undefined)) };
  const body = {
    ...source,
    database: flags.db || undefined,
    project: project?.id,
    name: project ? undefined : name,
    framework: explicit.framework ?? (project ? undefined : report.settings.framework ?? undefined),
    buildCommand: explicit.buildCommand,
    runCommand: explicit.runCommand,
    outputDir: explicit.outputDir,
    rootDir: explicit.rootDir,
    port: explicit.port,
    version: report.settings.version ?? undefined,
    env: Object.keys(env).length ? env : undefined,
    message: flags.message,
  };
  const created = await client.request<{
    deployment: { id: string; projectId: string; status: string; url: string | null; instant?: "done" | "live" | null };
    project: { id: string; name: string; framework: string };
    database?: { id: string; name: string; type: string } | null;
  }>("POST", "/deployments", body, { timeoutMs: 120_000 });
  const deployment = created.deployment;
  await writeLink(dir, { projectId: created.project.id, name: created.project.name });

  out.event({ type: "deployment", ...deployment, project: created.project, database: created.database ?? undefined });
  if (created.database) out.info(`${color.green("✔")} Database ${color.bold(created.database.name)} ${color.dim("→ DATABASE_URL")}`);
  if (deployment.instant) {
    out.event({ type: "result", ok: true, done: true, deployment, project: created.project, database: created.database ?? undefined, feedback: FEEDBACK_HINT });
    out.info(`${color.green("✔")} Ready: ${color.bold(color.cyan(deployment.url ?? ""))}`);
    if (deployment.instant === "live") {
      out.info(color.dim(`It is live now while Nept builds its permanent container. Follow that with: nept logs ${deployment.id} --follow`));
    }
    return;
  }
  out.info(`${color.green("✔")} Deployment ${color.bold(deployment.id)} started${deployment.url ? ` for ${color.cyan(deployment.url)}` : ""}`);

  if (!flags.wait) {
    out.event({ type: "result", ok: true, done: false, deployment, project: created.project });
    out.info(color.dim(`Follow it with: nept logs ${deployment.id} --follow`));
    return;
  }

  // 4. Follow the build logs until it finishes.
  out.info(color.dim("Building…\n"));
  const timeoutMs = flags.timeout ? Number(flags.timeout) * 1000 : undefined;
  const attempts: { version: string | null; errors: string[] }[] = [];
  const status = await followLogs(ctx, deployment.id, { timeoutMs, attempts });
  const final = (await client.request<{ deployment: ApiDeployment }>("GET", `/deployments/${deployment.id}`)).deployment;
  const ok = status === "succeeded";
  out.event({ type: "result", ok, done: status !== null, deployment: final, project: created.project, feedback: status === null ? undefined : FEEDBACK_HINT });

  if (status === null) {
    out.info(color.yellow(`\nStill building after the timeout. Follow it with: nept logs ${deployment.id} --follow`));
    return;
  }
  if (!ok) {
    // The build's own error lines, so an agent can act without reading hundreds of log lines.
    // First attempt that logged errors = the project's own runtime version (see followLogs).
    const first = attempts.find((a) => a.errors.length > 0);
    const errorLogs = first?.errors ?? [];
    // Quote the start of the excerpt, minus lines that only say a step failed.
    const generic = /^(Command failed with exit code \d+|Error: building at STEP .*|subprocess exited with status \d+)$/s;
    const cause = errorLogs
      .filter((line) => !generic.test(line.trim()))
      .map((line) =>
        line
          .replace(/\s+at (?:async )?(?:[^\s()]+ )?\([^)]*\)/g, "") // stack frames: "at fn (file:…:1:2)"
          .replace(/\s+at (?:async )?(?:file|node):\S+/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter(Boolean)
      .join(" ")
      .slice(0, 500);
    throw new CliError(
      `Deployment ${deployment.id} ${status}.${cause ? ` Build error: ${cause}` : ""} Full build log: \`nept logs ${deployment.id}\`.`,
      "deployment_failed",
      {
        deploymentId: deployment.id,
        status,
        feedback: FEEDBACK_HINT,
        runtimeVersion: first?.version ?? null,
        buildAttempts: attempts.length,
        errorLogs,
      },
    );
  }
  out.info(`\n${color.green("✔")} Ready: ${color.bold(color.cyan(final.url ?? deployment.url ?? ""))}`);
}

/** `nept link`: connects this folder to an existing project (writes .nept/project.json). */
export async function link(dirArg: string | undefined, flags: { project?: string }, cmd: Command) {
  const { out, client } = await context(cmd);
  client.requireToken();
  const dir = await projectDir(dirArg);
  const neptJson = await readNeptJson(dir);
  const current = await readLink(dir);
  const ref = flags.project ?? neptJson.name ?? defaultProjectName(dir);
  const project = await getProject(client, ref);
  if (!project) {
    throw new CliError(`Project "${ref}" not found. Pass --project <name>, or run \`nept deploy\` to create it.`, "not_found");
  }
  await writeLink(dir, { projectId: project.id, name: project.name });
  out.result({ ok: true, project, previous: current }, () =>
    out.info(`${color.green("✔")} Linked ${dir} to ${color.bold(project.name)}${project.url ? ` (${project.url})` : ""}`),
  );
}
