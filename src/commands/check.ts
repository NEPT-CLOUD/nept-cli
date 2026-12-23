import type { Command } from "commander";
import { CliError } from "../api.ts";
import { loadCatalog } from "../catalog.ts";
import { runCheck, type CheckReport, type Issue } from "../check.ts";
import { color, formatBytes, type Output } from "../output.ts";
import { defaultProjectName, readLink, readNeptJson, slugifyProjectName, type ProjectSettings } from "../project.ts";
import {
  context,
  envFromFlags,
  getProject,
  projectDir,
  settingsFromFlags,
  settingsFromProject,
  type ApiProject,
  type Context,
  type SettingsFlags,
} from "./shared.ts";

const ICONS: Record<Issue["severity"], string> = { error: "✖", warning: "▲", info: "•" };

export function printIssues(issues: Issue[]) {
  for (const issue of issues) {
    const paint = issue.severity === "error" ? color.red : issue.severity === "warning" ? color.yellow : color.cyan;
    process.stderr.write(`  ${paint(`${ICONS[issue.severity]} ${issue.code}`)}  ${issue.message}\n`);
    if (issue.fix) process.stderr.write(`    ${color.dim("fix:")} ${issue.fix}\n`);
  }
}

export function printSettings(report: CheckReport) {
  const s = report.settings;
  const rows: [string, string][] = [
    ["Framework", s.framework ? `${s.framework}${s.frameworkSource ? color.dim(` (${s.frameworkSource})`) : ""}` : color.red("unknown")],
    ["Runtime", s.version ? `${s.version}${s.versionSource ? color.dim(` (${s.versionSource})`) : ""}` : color.dim("auto")],
  ];
  if (s.rootDir !== ".") rows.push(["Root dir", s.rootDir]);
  if (s.buildCommand.length) rows.push(["Build", s.buildCommand.join(" && ")]);
  if (s.stackType === "backend" || s.stackType === "fullstack") rows.push(["Start", `${s.runCommand}  ${color.dim(`→ port ${s.port}`)}`]);
  else if (s.stackType === "frontend") rows.push(["Output", s.outputDir]);
  const skipped = report.upload.envFilesSkipped.length ? color.dim(`  (not uploaded: ${report.upload.envFilesSkipped.join(", ")})`) : "";
  rows.push(["Upload", `${report.upload.files} files, ${formatBytes(report.upload.bytes)}${skipped}`]);
  for (const [label, value] of rows) process.stderr.write(`  ${color.dim(label.padEnd(10))} ${value}\n`);
}

export function summarize(issues: Issue[]) {
  const count = (severity: Issue["severity"]) => issues.filter((i) => i.severity === severity).length;
  const errors = count("error");
  const warnings = count("warning");
  const parts = [`${errors} error${errors === 1 ? "" : "s"}`, `${warnings} warning${warnings === 1 ? "" : "s"}`];
  return { errors, warnings, text: parts.join(", ") };
}

/** Loads flags, nept.json, the linked project (when logged in) and the env, then runs the static check. */
export async function prepareCheck(ctx: Context, dirArg: string | undefined, flags: SettingsFlags & { project?: string; db?: boolean }) {
  const dir = await projectDir(dirArg);
  const catalogLoading = loadCatalog(ctx.client); // alongside the project lookup below; never rejects
  const [neptJson, link] = await Promise.all([readNeptJson(dir), readLink(dir)]);
  const flagSettings = settingsFromFlags(flags);
  const env = await envFromFlags(flags, dir);

  // The project this folder deploys to: --project, else the linked one, else one with the same name.
  const name = slugifyProjectName(flagSettings.name ?? neptJson.name ?? link?.name ?? defaultProjectName(dir));
  let project: ApiProject | null = null;
  let linkStale = false;
  if (ctx.client.token) {
    try {
      const ref = flags.project ?? link?.projectId;
      if (ref) project = await getProject(ctx.client, ref);
      if (!project && flags.project) throw new CliError(`Project "${flags.project}" not found.`, "not_found");
      linkStale = Boolean(link && !project && !flags.project);
      if (!project && name) project = await getProject(ctx.client, name);
    } catch (error) {
      if (!(error instanceof CliError && error.code === "unauthorized")) throw error;
      ctx.out.notice(color.yellow("Your saved login is no longer valid; checking without the project's settings. Run `nept login`."));
    }
  }

  const remote: ProjectSettings | null = project ? settingsFromProject(project) : null;
  const providedEnv = [...Object.keys(env), ...(project?.envKeys ?? []), ...(flags.db ? ["DATABASE_URL"] : [])];
  const catalog = await catalogLoading;
  const result = await runCheck({ dir, flags: flagSettings, neptJson, remote, providedEnv, client: ctx.client }, { catalog });
  return { ...result, features: catalog?.features ?? {}, dir, neptJson, link, linkStale, name: project?.name ?? name, flagSettings, env, project };
}

type CheckFlags = SettingsFlags & {
  project?: string;
  strict?: boolean;
};

/**
 * `nept check`: tells you (or an AI agent, with --json) whether a project can
 * be deployed, before anything is uploaded.
 */
export async function check(dirArg: string | undefined, flags: CheckFlags, cmd: Command) {
  const ctx = await context(cmd);
  const { out } = ctx;
  const prepared = await prepareCheck(ctx, dirArg, flags);
  const report: CheckReport = prepared.report;

  if (!out.json) {
    out.info(`${color.bold("Checking")} ${prepared.dir}\n`);
    printSettings(report);
  }

  const { errors, warnings, text } = summarize(report.issues);
  const failed = errors > 0 || (flags.strict === true && warnings > 0);
  report.ok = !failed;

  out.result(report, () => {
    process.stderr.write("\n");
    if (report.issues.length) {
      printIssues(report.issues);
      process.stderr.write("\n");
    }
    if (failed) process.stderr.write(`${color.red("✖")} ${text}. Fix these before deploying.\n`);
    else {
      process.stderr.write(`${color.green("✔")} Ready to deploy${warnings ? ` (${text})` : ""}. Run ${color.bold("nept deploy")}.\n`);
    }
  });
  if (failed) process.exitCode = 1;
}
