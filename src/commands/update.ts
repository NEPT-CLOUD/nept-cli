import type { Command } from "commander";
import type { GlobalOptions } from "../config.ts";
import { color, Output } from "../output.ts";
import { CliError } from "../api.ts";
import { compareVersions, takeLock, updateNow } from "../update.ts";

/** `nept update [--check]`: install the newest release now (release binaries update themselves in the background too). */
export async function update(options: { check?: boolean }, cmd: Command) {
  const out = new Output(Boolean((cmd.optsWithGlobals() as GlobalOptions).json));
  out.info(color.dim("Checking for a newer nept..."));
  // A background update may be running: wait for it rather than race it for the same file.
  const release = options.check ? null : await takeLock(2 * 60_000);
  if (!options.check && !release) {
    throw new CliError("Another nept update is still running. Try again in a minute.", "update_failed");
  }
  let result: Awaited<ReturnType<typeof updateNow>>;
  try {
    result = await updateNow({ checkOnly: options.check });
  } finally {
    await release?.();
  }
  const available = Boolean(options.check && result.latest && compareVersions(result.latest, result.current) > 0);
  out.result({ ...result, updateAvailable: available }, () => {
    if (result.updated) process.stdout.write(`Updated nept ${result.current} -> ${result.latest} (${result.path})\n`);
    else if (!result.latest) process.stdout.write(`nept ${result.current}: no release published yet\n`);
    else if (available) process.stdout.write(`nept ${result.latest} is available (you have ${result.current}). Run \`nept update\`.\n`);
    else process.stdout.write(`nept ${result.current} is up to date\n`);
  });
}
