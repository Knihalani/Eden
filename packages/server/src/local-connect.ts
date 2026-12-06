/**
 * `eden-local connect`: the connector hub. One command per integration, no JSON by hand:
 *
 *   eden-local connect google [--client-id ID] [--client-secret SECRET]   Gmail + Calendar in one flow
 *   eden-local connect mcp <id> <url> [Header=value …]                    wrap any MCP server
 *   eden-local connect list                                               what is connected
 *   eden-local connect forget <id>                                        drop one
 *
 * Google is the deliberate exception to Eden's no-OAuth history (D108): the embedded product owns tokens
 * there, but a personal user has no host product — they are their own host, so the loopback flow CLI apps
 * use (gcloud, rclone) is theirs. The OAuth client is the user's own: Google does not hand out installed-app
 * clients, and sharing one across every Eden user would make one person's abuse everyone's ban. The first
 * run prints the exact console clicks; the values persist in the home so the flow is once per machine.
 *
 * Specs land in the user-sources file (`{"users": {"local/local": […]}}`) — local mode is one user on one
 * machine. Tokens are written into the file itself (mode 0600): env indirection would scatter one secret
 * across two places for a single-user runtime. The runtime re-reads the file within seconds, so a connected
 * source is live without a restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { edenHome } from "@eden/protocol";

const usage = `usage: eden-local connect google [--client-id ID] [--client-secret SECRET]
       eden-local connect mcp <id> <url> [Header-Name=value …]
       eden-local connect list
       eden-local connect forget <id>`;

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
];

interface UsersFile {
  users: Record<string, unknown[]>;
}

function usersFilePath(env: typeof process.env): string {
  return env.EDEN_USER_SOURCES_FILE ?? join(env.EDEN_HOME ?? edenHome(), "user-sources.json");
}

function readUsersFile(path: string): UsersFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { users: {} }; // Absent means: start clean.
  }
  // Present but unreadable is never "empty": rewriting it as one would erase every connector it holds,
  // other users' entries included.
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON — fix or remove it by hand; nothing was written`);
  }
  if (!raw || typeof raw !== "object" || typeof (raw as UsersFile).users !== "object") {
    throw new Error(`${path} is not a users file — fix or remove it by hand; nothing was written`);
  }
  return raw as UsersFile;
}

function writeUsersFile(path: string, data: UsersFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

const KEY = "local/local";

function upsertSpecs(path: string, specs: Record<string, unknown>[]): void {
  const data = readUsersFile(path);
  const list = (data.users[KEY] ?? []) as Record<string, unknown>[];
  const ids = new Set(specs.map((s) => String(s.id)));
  data.users[KEY] = [...list.filter((s) => !ids.has(String((s as { id?: string }).id))), ...specs];
  writeUsersFile(path, data);
}

function googleClientConfig(args: string[], env: typeof process.env): { id: string; secret: string } | null {
  let id = env.EDEN_GOOGLE_CLIENT_ID ?? "";
  let secret = env.EDEN_GOOGLE_CLIENT_SECRET ?? "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--client-id") id = args[++i] ?? "";
    if (args[i] === "--client-secret") secret = args[++i] ?? "";
  }
  // Persisted from an earlier connect: the flow is once per machine, not once per token renewal.
  const cfgPath = join(env.EDEN_HOME ?? edenHome(), "google-client.json");
  if ((!id || !secret) && existsSync(cfgPath)) {
    try {
      const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as { clientId?: string; clientSecret?: string };
      id = id || saved.clientId || "";
      secret = secret || saved.clientSecret || "";
    } catch {
      /* Re-prompt below. */
    }
  }
  if (!id || !secret) return null;
  return { id, secret };
}

function saveGoogleClient(env: typeof process.env, id: string, secret: string): void {
  const dir = env.EDEN_HOME ?? edenHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfgPath = join(dir, "google-client.json");
  const tmp = `${cfgPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ clientId: id, clientSecret: secret })}\n`, { mode: 0o600 });
  renameSync(tmp, cfgPath);
}

/** The loopback redirect flow: a one-shot server on a random port catches the code Google sends back. */
async function googleFlow(client: { id: string; secret: string }): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}> {
  const state = randomBytes(12).toString("hex");
  let redirectUri = "";
  const code = await new Promise<string>((resolve, reject) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        // State first, always: anything without it — including a stranger's ?error= — is noise on a
        // loopback port any local process can hit, and must not end a real sign-in.
        if (url.searchParams.get("state") !== state) {
          return new Response("missing or mismatched state", { status: 400 });
        }
        const error = url.searchParams.get("error");
        if (error) {
          setTimeout(() => server.stop(true), 100);
          reject(new Error(`google refused: ${error}`));
          return new Response("Authorization refused — you can close this tab.", { status: 200 });
        }
        const code = url.searchParams.get("code");
        if (!code) {
          return new Response("missing code", { status: 400 });
        }
        setTimeout(() => server.stop(true), 100);
        resolve(code);
        return new Response("Eden is connected — you can close this tab and go back to the terminal.", {
          status: 200,
        });
      },
    });
    redirectUri = `http://127.0.0.1:${server.port}`;
    const params = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GOOGLE_SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      state,
    });
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
    console.log("eden-local connect: open this in the browser of the Google account Eden may read:");
    console.log(`eden-local connect: ${authUrl}`);
    // A browser open is a convenience, never a failure: headless machines paste the URL elsewhere.
    try {
      const argv =
        process.platform === "darwin"
          ? ["open", authUrl]
          : // `start` is a cmd builtin, not an executable; and a missing opener anywhere is a courtesy
            // lost, never a failed sign-in — the printed URL is the real interface.
            process.platform === "win32"
            ? // cmd's own quoting cannot protect the URL's `&` separators through `start`; rundll32's
              // protocol handler takes the URL as one argument verbatim.
              ["rundll32", "url.dll,FileProtocolHandler", authUrl]
            : ["xdg-open", authUrl];
      Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" }).exited.catch(() => undefined);
    } catch {
      /* No opener: the user pastes the URL. */
    }
    setTimeout(() => {
      server.stop(true);
      reject(new Error("timed out after 5 minutes waiting for the browser"));
    }, 300_000);
  });
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: client.id,
      client_secret: client.secret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) throw new Error(`google token exchange failed (${tokenRes.status})`);
  const body = (await tokenRes.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
  };
}

async function connectGoogle(args: string[], env: typeof process.env): Promise<number> {
  const client = googleClientConfig(args, env);
  if (!client) {
    console.log(`eden-local connect: Google needs an OAuth client of your own — two minutes once per machine:
eden-local connect:   1. open https://console.cloud.google.com/apis/credentials
eden-local connect:   2. enable the Gmail API and Google Calendar API (APIs & Services → Library)
eden-local connect:   3. "Create credentials" → "OAuth client ID" → application type "Desktop app"
eden-local connect:   4. re-run with the values — they are saved in the home, so this is the only time:
eden-local connect:      eden-local connect google --client-id … --client-secret …`);
    return 1;
  }
  const tokens = await googleFlow(client);
  saveGoogleClient(env, client.id, client.secret);
  const path = usersFilePath(env);
  const shared = {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    clientId: client.id,
    clientSecret: client.secret,
    expiresAt: tokens.expiresAt,
  };
  upsertSpecs(path, [
    { kind: "gmail", id: "gmail", description: "Gmail: the user's mail", ...shared },
    {
      kind: "calendar",
      id: "calendar",
      description: "Google Calendar: the user's events",
      listsByTime: true,
      ...shared,
    },
  ]);
  console.log(`eden-local connect: gmail + calendar are live in ${path} — no restart needed`);
  return 0;
}

function connectMcp(args: string[], env: typeof process.env): number {
  const [id, url, ...pairs] = args;
  if (!id || !url || !/^https?:\/\//.test(url) || !/^[A-Za-z0-9._:@-]+$/.test(id)) {
    console.error(usage);
    return 2;
  }
  const headers: Record<string, string | { env: string }> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      console.error(`eden-local connect mcp: headers are Name=value, got "${pair.slice(0, 20)}"`);
      return 2;
    }
    const value = pair.slice(eq + 1);
    // A $VAR value stores the indirection, never the secret: neither argv (visible to every local
    // account in ps) nor the file then holds it. A literal works but is exactly that exposure.
    if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
      const varName = value.slice(1);
      headers[pair.slice(0, eq)] = { env: varName };
      // Local mode scrubs inherited Eden/model credentials from the server's environment (D2109): an
      // indirection naming one of those prefixes can never resolve, and the directory refuses at startup.
      if (/^(EDEN_|OPENROUTER_|ANTHROPIC_|HAIKU_)/.test(varName)) {
        console.error(
          `eden-local connect mcp: warning — ${varName} starts with a prefix local mode strips from the ` +
            `server's environment; use a name outside EDEN_/OPENROUTER_/ANTHROPIC_/HAIKU_.`,
        );
      }
    } else {
      headers[pair.slice(0, eq)] = value;
      if (/token|key|auth|secret/i.test(pair.slice(0, eq))) {
        console.error(
          `eden-local connect mcp: note — ${pair.slice(0, eq)}'s literal is visible in ps and the file. ` +
            `Name='$VAR' (quoted, so the shell passes it through) stores an environment indirection instead.`,
        );
      }
    }
  }
  const plaintext = url.startsWith("http://") && !/^http:\/\/(127\.|localhost|\[::1\])/.test(url);
  if (plaintext && Object.keys(headers).length > 0) {
    console.error(
      "eden-local connect mcp: warning — credentials over plaintext http are readable on-path; prefer https",
    );
  }
  const path = usersFilePath(env);
  upsertSpecs(path, [
    {
      kind: "mcp",
      id,
      description: `${id} (MCP)`,
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    },
  ]);
  console.log(`eden-local connect: ${id} is live in ${path} — no restart needed`);
  return 0;
}

function connectList(env: typeof process.env): number {
  const data = readUsersFile(usersFilePath(env));
  const list = (data.users[KEY] ?? []) as { kind?: string; id?: string; description?: string }[];
  if (list.length === 0) {
    console.log("eden-local connect: nothing connected yet — connect google, or connect mcp <id> <url>");
    return 0;
  }
  for (const spec of list) {
    console.log(`  ${spec.id ?? "?"} (${spec.kind ?? "?"}) — ${spec.description ?? ""}`);
  }
  return 0;
}

function connectForget(args: string[], env: typeof process.env): number {
  const [id] = args;
  if (!id) {
    console.error(usage);
    return 2;
  }
  const path = usersFilePath(env);
  const data = readUsersFile(path);
  const list = (data.users[KEY] ?? []) as { id?: string }[];
  const before = list.length;
  data.users[KEY] = list.filter((s) => s.id !== id);
  writeUsersFile(path, data);
  console.log(
    (data.users[KEY] as unknown[]).length < before
      ? `eden-local connect: forgot ${id}`
      : `eden-local connect: ${id} was not connected`,
  );
  return 0;
}

export async function runLocalConnect(args: string[], env = process.env): Promise<number> {
  const [sub, ...rest] = args;
  try {
    if (sub === "google") return await connectGoogle(rest, env);
    if (sub === "mcp") return connectMcp(rest, env);
    if (sub === "list") return connectList(env);
    if (sub === "forget") return connectForget(rest, env);
  } catch (e) {
    console.error(`eden-local connect: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  console.error(usage);
  return 2;
}
