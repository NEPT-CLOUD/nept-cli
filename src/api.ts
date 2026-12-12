import { VERSION, resolveApiUrl, resolveToken, type GlobalOptions } from "./config.ts";

/**
 * Errors carry a stable `code` (from the API, or one of the CLI's own) so
 * `--json` output can be handled by scripts and AI agents.
 */
export class CliError extends Error {
  constructor(
    message: string,
    public code = "error",
    public details?: Record<string, unknown>,
    public exitCode = 1,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export const USER_AGENT = `nept-cli/${VERSION} (${process.platform}; ${process.arch}; bun ${Bun.version})`;

type RequestOptions = { auth?: boolean; timeoutMs?: number };

export type Client = {
  apiUrl: string;
  token: string | null;
  request<T>(method: string, path: string, body?: unknown, init?: RequestOptions): Promise<T>;
  requireToken(): string;
};

export async function createClient(opts: GlobalOptions): Promise<Client> {
  let apiUrl: string;
  try {
    apiUrl = resolveApiUrl(opts);
  } catch (error: any) {
    throw new CliError(error.message, "insecure_api_url", undefined, 2);
  }
  const token = await resolveToken(opts, apiUrl);

  const requireToken = () => {
    if (!token) throw new CliError("Not logged in. Run `nept login` (or set NEPT_TOKEN).", "unauthorized");
    return token;
  };

  async function request<T>(method: string, path: string, body?: unknown, init: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { "user-agent": USER_AGENT, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (init.auth !== false) headers.authorization = `Bearer ${requireToken()}`;

    let response: Response;
    try {
      response = await fetch(`${apiUrl}/api/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
      });
    } catch (error: any) {
      throw new CliError(`Could not reach ${apiUrl}: ${error?.message || error}`, "network_error");
    }

    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON
    }
    if (!response.ok) {
      const err = data?.error;
      throw new CliError(
        err?.message || `${method} ${path} failed with HTTP ${response.status}`,
        err?.code || `http_${response.status}`,
        { status: response.status, ...(err?.details || {}) },
      );
    }
    return data as T;
  }

  return { apiUrl, token, request, requireToken };
}
