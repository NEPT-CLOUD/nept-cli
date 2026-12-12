/**
 * Human output goes to stderr and the result goes to stdout, so
 * `nept deploy --json | jq` and agents reading stdout only ever see JSON.
 */

const useColor = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

export const color = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
};

export class Output {
  constructor(public json: boolean) {}

  /** Progress and messages for people. Silent in --json mode. */
  info(message: string) {
    if (!this.json) process.stderr.write(message + "\n");
  }

  /** Always shown (on stderr), even in --json mode. Use for things a person must act on. */
  notice(message: string) {
    process.stderr.write(message + "\n");
  }

  /** The command's result: JSON on stdout in --json mode, otherwise the human text. */
  result(data: unknown, human?: () => void) {
    if (this.json) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    else if (human) human();
  }

  /** One JSON object per line, for long-running commands (login, deploy --follow). */
  event(data: Record<string, unknown>) {
    if (this.json) process.stdout.write(JSON.stringify(data) + "\n");
  }
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function table(rows: string[][]) {
  if (rows.length === 0) return "";
  // Width of visible text: ANSI colour codes take no space.
  const visible = (cell: string | undefined) => (cell ?? "").replace(/\x1b\[[0-9;]*m/g, "").length;
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => visible(r[i]))));
  return rows
    .map((r) => r.map((cell, i) => (cell ?? "") + " ".repeat(Math.max(0, (widths[i] ?? 0) - visible(cell)))).join("  ").trimEnd())
    .join("\n");
}
