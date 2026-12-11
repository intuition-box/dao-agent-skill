/**
 * Quest browser handoff: the local listener behind `await-link`. Same pattern as a command-line tool that
 * signs in through a browser — the agent opens the member's Quest profile with the setup code in the URL
 * fragment and a return address on 127.0.0.1; the profile sends the link code back there. Nothing is pasted.
 *
 *   browser opens   <questUrl>#agent-setup=<setup code>&return=<encodeURIComponent(http://127.0.0.1:<port>/<id>)>
 *   OPTIONS /<id>              204 + CORS / private-network headers
 *   POST    /<id>  (text/plain body = the link code)   200 {"status":"ok","scopes":[…]}
 *                                                      422 {"status":"error","code":"…","reason":"…"}
 *   GET     /<id>?link=<link code>                     the same, answered with a small HTML page
 *   anything else                                      404, no CORS headers
 *
 * The link code is not a secret (only the agent key can use it), and every request is untrusted input:
 * it goes through the full `import-link` checks (`core/import-link.ts`) and nothing from it is echoed
 * unescaped. The listener binds 127.0.0.1 only, on a random free port, answers only on the random path,
 * stops after the first accepted code or at the timeout, and keeps its state in
 * `…/delegations/<chainId>/<wallet>/quest-handoff.json` for `await-link --check` and `status`.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Address } from "viem";
import type { ImportLinkDeps } from "./import-link.js";
import type { Network } from "./networks.js";
import { saveHandoff, type HandoffState, type QuestScope } from "./store.js";

export const DEFAULT_QUEST_URL = "https://quest.dao.intuition.box/app/profile";
/** Largest request body read (a link code is at most 64 000 characters). */
export const MAX_BODY_BYTES = 64 * 1024;

export const SUCCESS_TEXT = "Your agent has its limits. You can close this tab and go back to your agent.";

/** The address the browser is opened at. The fragment never leaves the browser. */
export const handoffUrl = (questUrl: string, setupCode: string, returnUrl: string) => `${questUrl}#agent-setup=${setupCode}&return=${encodeURIComponent(returnUrl)}`;

export const returnUrlOf = (s: Pick<HandoffState, "port" | "id">) => `http://127.0.0.1:${s.port}/${s.id}`;

/** Is the listener of this state file really there? Asked to the listener itself, not guessed from the pid. */
export async function handoffAnswers(s: HandoffState | null): Promise<boolean> {
  if (!s || s.state !== "waiting" || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535 || !/^[0-9a-f]{32}$/.test(String(s.id))) return false;
  try {
    const r = await fetch(returnUrlOf(s), { method: "OPTIONS", signal: AbortSignal.timeout(700) });
    return r.status === 204;
  } catch {
    return false;
  }
}

const esc = (s: string) => s.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the member reads in the browser when a code is refused (GET variant). The agent gets `code` and `reason`. */
const PLAIN: Record<string, string> = {
  bad_link_code: "The limits arrived incomplete. Go back to your Quest profile and send them again.",
  wrong_code_type: "This is the setup your agent sent to Quest, not the limits Quest sends back. Go back to your Quest profile and sign your limits.",
  unsupported_version: "Your Quest profile uses a newer format than your agent knows. Ask your agent to update its Intuition skill.",
  wrong_chain: "These limits are for another network than the one your agent is working on.",
  agent_mismatch: "These limits are for another agent. Ask your agent to open your Quest profile again.",
  wallet_mismatch: "These limits are for another wallet than the one your agent was set up with. Connect that wallet in your Quest profile.",
  no_ceiling: "Your agent has no setup on record for this wallet. Ask your agent to run the setup again.",
  account_mismatch: "These limits name an account that is not your wallet's agent delegation account. Tell your agent.",
  account_not_deployed: "Your agent delegation account is not created yet. Ask your agent to open your Quest profile again.",
  link_ceiling_replaced: "Your setup was signed again since these limits were made. Ask your agent to open your Quest profile again, then set your limits.",
  link_ceiling_revoked: "The permission these limits depend on was revoked. Ask your agent to run the setup again.",
  link_ceiling_expired: "The permission these limits depend on has expired. Ask your agent to run the setup again.",
  link_expired: "These limits have already expired. Set new ones in your Quest profile.",
  link_revoked: "These limits were revoked. Set new ones in your Quest profile.",
  link_bad_signature: "These limits were not signed by your wallet. Sign them again in your Quest profile, with the wallet your agent was set up with.",
  handoff_closed: "Your agent already received its limits.",
  missing_link: "This address carries no limits. Go back to your Quest profile and send them again.",
};
const plain = (code: string) => PLAIN[code] ?? "Your agent refused these limits. Tell your agent: it knows why.";

function page(ok: boolean, text: string, detail?: string): string {
  const title = ok ? "Your agent has its limits" : "Your agent could not take these limits";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f6f6f4;color:#1b1b1b}main{max-width:34rem;margin:18vh auto 0;padding:0 1.5rem}h1{font-size:1.35rem;margin:0 0 .75rem}p{margin:0 0 .75rem}.d{color:#666;font-size:.85rem;overflow-wrap:anywhere}@media(prefers-color-scheme:dark){body{background:#161616;color:#eee}.d{color:#999}}</style>
</head><body><main><h1>${esc(ok ? "Done" : title)}</h1><p>${esc(text)}</p>${detail ? `<p class="d">Detail for your agent: ${esc(detail)}</p>` : ""}</main></body></html>
`;
}

type Outcome = { ok: true; scopes: QuestScope[] } | { ok: false; http: number; code: string; reason: string };

export type HandoffListener = {
  port: number;
  id: string;
  returnUrl: string;
  stateFile: string;
  state: () => HandoffState;
  /** Resolves with the final state: `imported`, `expired` or `failed`. */
  done: Promise<HandoffState>;
  /** Stop without changing the state file (used when another listener takes over). */
  stop: () => void;
};

export type HandoffOptions = {
  net: Network;
  wallet: Address;
  timeoutMs: number;
  /** Tests: chain reads and the agent address of `importLinkCode`. */
  importDeps?: ImportLinkDeps;
};

export async function startHandoffListener(o: HandoffOptions): Promise<HandoffListener> {
  const id = randomBytes(16).toString("hex");
  const path = `/${id}`;
  let state: HandoffState;
  let stateFile = "";
  let closed = false;
  let resolveDone!: (s: HandoffState) => void;
  const done = new Promise<HandoffState>((r) => (resolveDone = r));
  /** One code at a time: a second request waits for the first one's verdict. */
  let queue: Promise<unknown> = Promise.resolve();

  const save = () => (stateFile = saveHandoff(o.net.chainId, o.wallet, state));

  const cors = (req: IncomingMessage): Record<string, string> => ({
    "Access-Control-Allow-Origin": typeof req.headers.origin === "string" && req.headers.origin ? req.headers.origin : "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Allow-Private-Network": "true",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  });
  const sendJson = (req: IncomingMessage, res: ServerResponse, http: number, body: unknown, extra: Record<string, string> = {}, after?: () => void) => {
    res.writeHead(http, { ...cors(req), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
    res.end(JSON.stringify(body), after);
  };
  const sendHtml = (req: IncomingMessage, res: ServerResponse, http: number, html: string, after?: () => void) => {
    res.writeHead(http, {
      ...cors(req),
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(html, after);
  };

  const finish = (final: HandoffState["state"], patch: Partial<HandoffState> = {}) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    state = { ...state, ...patch, state: final };
    try {
      save();
    } catch {}
    server.close();
    server.closeAllConnections?.();
    resolveDone(state);
  };

  const process_ = (code: string): Promise<Outcome> => {
    const run = async (): Promise<Outcome> => {
      if (closed) return { ok: false, http: 410, code: "handoff_closed", reason: "this agent already received its limits, or stopped waiting — ask it to open the Quest profile again" };
      try {
        const { importLinkCode } = await import("./import-link.js");
        const r = await importLinkCode(o.net, code, { ...o.importDeps, expectWallet: o.wallet });
        state = { ...state, importedAt: new Date().toISOString(), scopes: r.scopes };
        delete state.lastError;
        return { ok: true, scopes: r.scopes };
      } catch (e: any) {
        const { importRefusal } = await import("./import-link.js");
        const refusal = importRefusal(e);
        const err = refusal ?? { code: "unexpected", reason: String(e?.shortMessage ?? e?.message ?? e) };
        state = { ...state, lastError: { ...err, at: new Date().toISOString() } };
        try {
          save();
        } catch {}
        return { ok: false, http: refusal ? 422 : 500, ...err };
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  };

  /** Body as text, or null when it is larger than the cap (the rest is discarded, never stored). */
  const readBody = (req: IncomingMessage) =>
    new Promise<string | null>((resolve) => {
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        req.resume();
        return resolve(null);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on("data", (c: Buffer) => {
        if (over) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          over = true;
          chunks.length = 0;
          resolve(null);
        } else chunks.push(c);
      });
      req.on("end", () => !over && resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", () => !over && resolve(""));
    });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const raw = req.url ?? "";
    const q = raw.indexOf("?");
    if ((q < 0 ? raw : raw.slice(0, q)) !== path) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return void res.end("not found\n");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors(req));
      return void res.end();
    }
    if (req.method === "POST") {
      const body = await readBody(req);
      if (body === null)
        return sendJson(req, res, 413, { status: "error", code: "body_too_large", reason: `the body is larger than ${MAX_BODY_BYTES} bytes — a link code is one short line` }, { Connection: "close" }, () => req.destroy());
      const r = await process_(body);
      if (r.ok) return sendJson(req, res, 200, { status: "ok", scopes: r.scopes }, {}, () => finish("imported"));
      return sendJson(req, res, r.http, { status: "error", code: r.code, reason: r.reason });
    }
    if (req.method === "GET") {
      const link = q < 0 ? null : new URLSearchParams(raw.slice(q + 1)).get("link");
      if (!link) return sendHtml(req, res, 400, page(false, plain("missing_link")));
      const r = await process_(link);
      if (r.ok) return sendHtml(req, res, 200, page(true, SUCCESS_TEXT), () => finish("imported"));
      return sendHtml(req, res, r.http, page(false, plain(r.code), `${r.code}: ${r.reason}`));
    }
    return sendJson(req, res, 405, { status: "error", code: "method_not_allowed", reason: "use POST, GET or OPTIONS" }, { Allow: "POST, GET, OPTIONS" });
  };

  // A link code in a GET address can be longer than Node's default 16 KiB header limit.
  const server = createServer({ maxHeaderSize: MAX_BODY_BYTES + 16 * 1024 }, (req, res) => {
    handle(req, res).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("error\n");
      } catch {}
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as { port: number }).port;
  const startedAt = Date.now();
  state = { pid: process.pid, port, id, startedAt: new Date(startedAt).toISOString(), expiresAt: new Date(startedAt + o.timeoutMs).toISOString(), state: "waiting" };
  server.on("error", (e) => finish("failed", { lastError: { code: "listener_failed", reason: String(e?.message ?? e), at: new Date().toISOString() } }));
  // The verdict of a code being checked right at the deadline still counts.
  const timer = setTimeout(() => void queue.then(() => finish("expired")), o.timeoutMs);
  try {
    save();
  } catch (e) {
    clearTimeout(timer);
    server.close();
    throw e;
  }

  return {
    port,
    id,
    returnUrl: returnUrlOf(state),
    stateFile,
    state: () => state,
    done,
    stop: () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      resolveDone(state);
    },
  };
}
