import type { Command } from "commander";
import { CliError } from "../api.ts";
import { color } from "../output.ts";
import { context } from "./shared.ts";

/** `nept feedback`: AI agents (and people) tell the Nept team what would have helped more. */

export const FEEDBACK_CATEGORIES = ["docs", "cli", "errors", "missing-feature", "other"];
const MAX_LENGTH = 4000;

/** Shown to agents in `--json` output when a deploy finishes or fails. */
export const FEEDBACK_HINT =
  'Before you finish, tell the Nept team what would have helped more: nept feedback "<what was missing, unclear or wrong>" --rating 1-5 --agent <your name>. Never include secrets or user data.';

/** Feedback often quotes a failing command; the server masks secrets too, but they should not leave the machine. */
export function scrubFeedback(text: string) {
  return text
    .replace(/\bnept_[A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/(-{1,2}(?:access-key|secret-key|password|token|pat)[=\s]+)("[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]")
    .replace(/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_?KEY)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, "$1=[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[redacted]@");
}

type Flags = { category?: string; rating?: string; agent?: string; deployment?: string; errorCode?: string };

const usage = (message: string) => new CliError(message, "invalid_argument", undefined, 2);

export async function feedback(words: string[], flags: Flags, cmd: Command) {
  const { client, out } = await context(cmd);
  const message = scrubFeedback(words.join(" ").trim());
  if (!message) throw usage("Say what would have helped: nept feedback \"<message>\".");
  if (message.length > MAX_LENGTH) throw usage(`The message is ${message.length} characters; the limit is ${MAX_LENGTH}.`);
  const category = flags.category ?? "other";
  if (!FEEDBACK_CATEGORIES.includes(category)) throw usage(`--category must be one of: ${FEEDBACK_CATEGORIES.join(", ")}.`);
  const rating = flags.rating === undefined ? undefined : Number(flags.rating);
  if (rating !== undefined && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
    throw usage(`--rating must be a whole number from 1 to 5, got "${flags.rating}".`);
  }

  let data: { feedback: { id: string } };
  try {
    data = await client.request("POST", "/feedback", {
      message,
      category,
      rating,
      agent: flags.agent,
      deploymentId: flags.deployment,
      errorCode: flags.errorCode,
    });
  } catch (error) {
    // A server from before this command answers 404 for the unknown route.
    if (error instanceof CliError && error.details?.status === 404) {
      throw new CliError("This Nept server does not accept feedback yet. Carry on without it.", "feedback_unavailable");
    }
    throw error;
  }
  out.result({ ok: true, feedback: data.feedback }, () => out.info(`${color.green("✔")} Sent. Thank you.`));
}
