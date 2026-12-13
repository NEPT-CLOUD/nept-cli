import type { Command } from "commander";
import { hostname } from "node:os";
import { CliError, createClient } from "../api.ts";
import { loadLogin, localizeWebUrl, removeLogin, saveLogin } from "../config.ts";
import { color } from "../output.ts";
import { context } from "./shared.ts";

type User = { id: string; email: string | null; name: string | null; plan?: string | null };
type Me = { user: User; token: { id: string; name: string | null; source: string; expiresAt: string | null } | null };

type DeviceResponse = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

type TokenResponse = { access_token: string; token_type: string; token_id: string; expires_at: string | null; user: User };

/** The commands that can open a URL here, best first. Empty over SSH or on a server: the link is printed instead. */
function browserCommands(url: string): string[][] {
  const env = process.env;
  if (process.platform === "darwin") return [["open", url]];
  // Not `cmd /c start`: cmd.exe treats the & in query strings as a command separator.
  if (process.platform === "win32") return [["rundll32", "url.dll,FileProtocolHandler", url]];
  const cmds: string[][] = [];
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) cmds.push(["wslview", url], ["rundll32.exe", "url.dll,FileProtocolHandler", url]);
  if (env.DISPLAY || env.WAYLAND_DISPLAY) cmds.push(["xdg-open", url], ["sensible-browser", url], ["x-www-browser", url]);
  return cmds;
}

function openBrowser(url: string) {
  for (const cmd of browserCommands(url)) {
    if (!Bun.which(cmd[0]!)) continue;
    try {
      Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
      return true;
    } catch {
      // try the next one
    }
  }
  return false;
}

/**
 * `nept login`: the OAuth device flow (RFC 8628), like `vercel login`.
 * The CLI shows a short code, you approve it in the browser where you are
 * already signed in to Nept, and the CLI receives its own revocable token.
 * No password ever passes through the terminal.
 */
export async function login(options: { browser: boolean }, cmd: Command) {
  const ctx = await context(cmd);
  const { opts, out, client } = ctx;

  // `nept login --token <token>`: check a token created in the dashboard and save it.
  if (opts.token) {
    const me = await client.request<Me>("GET", "/user");
    await saveLogin(client.apiUrl, { token: opts.token, tokenId: me.token?.id, user: me.user, savedAt: new Date().toISOString() });
    out.result({ ok: true, apiUrl: client.apiUrl, user: me.user }, () => out.info(`${color.green("✔")} Logged in as ${me.user.email}`));
    return;
  }

  const clientName = `Nept CLI on ${hostname()}`.slice(0, 100);
  const device = await client.request<DeviceResponse>("POST", "/auth/device", { client_name: clientName }, { auth: false });
  device.verification_uri = localizeWebUrl(device.verification_uri);
  device.verification_uri_complete = localizeWebUrl(device.verification_uri_complete);

  out.event({
    type: "device_code",
    user_code: device.user_code,
    verification_uri: device.verification_uri,
    verification_uri_complete: device.verification_uri_complete,
    expires_in: device.expires_in,
  });
  // Shown even with --json (on stderr), because a person has to act on it.
  out.notice(`\nTo log in, open ${color.cyan(device.verification_uri_complete)}`);
  out.notice(`and check that it shows this code: ${color.bold(device.user_code)}\n`);

  const interactive = process.stdout.isTTY && !opts.json && !process.env.CI;
  if (options.browser && interactive && openBrowser(device.verification_uri_complete)) {
    out.info(color.dim("Opened your browser. Waiting for approval… (Ctrl+C to cancel)"));
  } else {
    out.info(color.dim("Waiting for approval… (Ctrl+C to cancel)"));
  }

  let interval = Math.max(device.interval, 1) * 1000;
  const deadline = Date.now() + device.expires_in * 1000;
  while (Date.now() < deadline) {
    await Bun.sleep(interval);
    let token: TokenResponse;
    try {
      token = await client.request<TokenResponse>("POST", "/auth/token", { device_code: device.device_code }, { auth: false });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      if (error.code === "authorization_pending" || error.code === "network_error") continue;
      if (error.code === "slow_down" || error.code === "rate_limited") {
        interval += 5_000;
        continue;
      }
      throw error; // access_denied, expired_token, ...
    }
    await saveLogin(client.apiUrl, {
      token: token.access_token,
      tokenId: token.token_id,
      user: token.user,
      savedAt: new Date().toISOString(),
    });
    out.event({ type: "result", ok: true, apiUrl: client.apiUrl, user: token.user, tokenExpiresAt: token.expires_at });
    out.info(`${color.green("✔")} Logged in as ${color.bold(token.user.email ?? token.user.id)}`);
    return;
  }
  throw new CliError("The login code expired before it was approved. Run `nept login` again.", "expired_token");
}

/** `nept logout`: revokes the saved token on the server, then forgets it. */
export async function logout(_options: unknown, cmd: Command) {
  const { opts, out, client } = await context(cmd);
  const saved = await loadLogin(client.apiUrl);
  if (!saved) {
    if (process.env.NEPT_TOKEN || process.env.NEPT_API_KEY) {
      out.notice("The token comes from NEPT_TOKEN/NEPT_API_KEY and is not saved; revoke it in the dashboard (CLI tokens).");
    }
    out.result({ ok: true, loggedOut: false, apiUrl: client.apiUrl }, () => out.info("Not logged in."));
    return;
  }

  let revoked = false;
  try {
    const savedClient = await createClient({ ...opts, token: saved.token });
    await savedClient.request("DELETE", "/tokens/current");
    revoked = true;
  } catch (error) {
    // An expired or already revoked token is fine; anything else is worth a warning.
    if (!(error instanceof CliError && error.code === "unauthorized")) {
      out.notice(`Could not revoke the token on the server (${(error as Error).message}). Revoke it in the dashboard if needed.`);
    }
  }
  await removeLogin(client.apiUrl);
  out.result({ ok: true, loggedOut: true, revoked, apiUrl: client.apiUrl }, () =>
    out.info(`${color.green("✔")} Logged out${saved.user.email ? ` ${saved.user.email}` : ""}.`),
  );
}

export async function whoami(_options: unknown, cmd: Command) {
  const { out, client } = await context(cmd);
  const me = await client.request<Me>("GET", "/user");
  out.result({ ...me, apiUrl: client.apiUrl }, () => {
    process.stdout.write(`${me.user.email ?? me.user.id}\n`);
    if (me.token?.expiresAt) out.info(color.dim(`token "${me.token.name ?? me.token.id}" expires ${me.token.expiresAt.slice(0, 10)}`));
  });
}
