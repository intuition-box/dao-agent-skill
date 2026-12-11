/**
 * Quest: hand the setup to the member's Quest profile and receive the working link(s) back, without
 * anything being pasted — the pattern command-line tools use to sign in through a browser.
 *
 *   node delegation/run.mjs await-link --chain testnet [--account 0x<user wallet>] [--quest-url <url>] [--timeout-min 30] [--no-open]
 *   node delegation/run.mjs await-link --check --chain testnet [--account 0x<user wallet>]
 *
 * The first form checks that there is a current setup code (as `setup-code` does), creates the agent
 * delegation account if it does not exist yet (paid by the agent), starts a listener on 127.0.0.1 in a
 * detached process, opens the browser at `<quest url>#agent-setup=<setup code>&return=<listener address>`,
 * prints one JSON object and returns at once. Only one listener per chain and wallet: a new call stops the
 * previous one. `--no-open` prints the address instead of opening it.
 *
 * `--check` prints the listener's state file: `waiting`, `imported`, `expired` or `failed`. Cheap; repeat
 * it while the member is in their Quest profile.
 *
 * The listener (`core/handoff.ts`, started as `quest-listener.ts`) runs every link code it receives
 * through the same checks as `import-link` and stops after the first accepted one, or at the timeout.
 * `setup-code` + `import-link` remain the fallback when the browser cannot reach this computer's 127.0.0.1.
 */
import { spawn } from "node:child_process";
import { closeSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { publicClient } from "../core/client.js";
import { bool, chainFlag, fail, main, out, parseArgs, str } from "../core/cli.js";
import { DEFAULT_QUEST_URL, handoffAnswers, handoffUrl, returnUrlOf } from "../core/handoff.js";
import { resolveNetwork } from "../core/networks.js";
import { agentWalletClient } from "../core/ows.js";
import { accountDeployJson, ensureAgentDelegationAccount } from "../core/quest-account.js";
import { currentSetupCode, questWallet } from "../core/setup-code.js";
import { handoffPath, loadAgentConfig, loadHandoff, saveSetupCode, type HandoffState } from "../core/store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function timeoutMinutes(v: string | undefined): number {
  const n = v === undefined ? 30 : Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1440) fail("bad_argument", `--timeout-min must be a number of minutes, up to 1440, got "${v}"`);
  return n;
}

/** https, or http on this computer (development). The setup goes in the fragment, so the address itself must not have one. */
function questUrl(v: string | undefined): string {
  const given = v ?? DEFAULT_QUEST_URL;
  let u: URL;
  try {
    u = new URL(given);
  } catch {
    return fail("bad_argument", `--quest-url is not a web address: "${given}"`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) fail("bad_argument", `--quest-url must start with https:// (http:// only for localhost), got "${given}"`);
  if (given.includes("#")) fail("bad_argument", "--quest-url must not contain a # part");
  if (u.username || u.password) fail("bad_argument", "--quest-url must not contain a user name or password");
  return given;
}

/** Open the member's default browser. Resolves false when no opener could be started. */
function openBrowser(url: string): Promise<boolean> {
  const [cmd, args, verbatim]: [string, string[], boolean] =
    process.platform === "darwin"
      ? ["open", [url], false]
      : process.platform === "win32"
        ? // `start` is a cmd builtin; the address is quoted so that cmd does not read its & as a separator.
          ["cmd", ["/d", "/s", "/c", `start "" "${url.replace(/"/g, "%22")}"`], true]
        : ["xdg-open", [url], false];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsVerbatimArguments: verbatim, windowsHide: true });
      const t = setTimeout(() => resolve(true), 1500);
      child.once("error", () => (clearTimeout(t), resolve(false)));
      child.once("exit", (code) => (clearTimeout(t), resolve(code === 0)));
      child.unref();
    } catch {
      resolve(false);
    }
  });
}

/** Stop the listener of an earlier call, after checking that it really is one (the pid alone could be anything). */
async function stopPrevious(prev: HandoffState | null) {
  if (!prev || !(await handoffAnswers(prev))) return;
  if (!Number.isInteger(prev.pid) || prev.pid <= 1 || prev.pid === process.pid) return;
  try {
    process.kill(prev.pid, "SIGTERM");
  } catch {}
  for (let i = 0; i < 20 && (await handoffAnswers(prev)); i++) await sleep(100);
}

const nextOf = (h: HandoffState | null, listening: boolean): string => {
  if (!h) return "no handoff on record — run await-link (without --check) to open the member's Quest profile";
  if (h.state === "imported") return "the limits arrived: run status, read the limits in force back to the member in plain words, then act with operations/delegated-write.md";
  if (h.state === "expired") return "nobody sent limits before the timeout — when the member is ready, run await-link again";
  if (h.state === "failed") return `the listener stopped (${h.lastError?.reason ?? "unknown reason"}) — run await-link again, or use the fallback: setup-code, then import-link`;
  if (!listening) return "the listener is no longer running — run await-link again, or use the fallback: setup-code, then import-link";
  if (h.lastError) return `still waiting; the last limits sent were refused (${h.lastError.code}) — tell the member what the reason says (operations/agent-setup-quest.md, error table), then check again`;
  return "still waiting for the member to set limits and sign in their Quest profile — check again in 20–30 s, or when they say it is done";
};

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));

  if (bool(args, "check")) {
    const wallet = questWallet(args, net);
    const handoff = loadHandoff(net.chainId, wallet);
    const listening = await handoffAnswers(handoff);
    return out({ status: "ok", chain: net.name, wallet, handoff, listening, next: nextOf(handoff, listening) });
  }

  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  const wallet = questWallet(args, net);
  const minutes = timeoutMinutes(str(args, "timeout-min"));
  const quest = questUrl(str(args, "quest-url"));
  const client = publicClient(net);
  const built = await currentSetupCode(client, net, wallet, agent);
  saveSetupCode(net.chainId, wallet, built.code);

  // The account must exist before a link can be checked: created at signing, retried here if that failed.
  const account = await ensureAgentDelegationAccount(client, net, wallet, () => agentWalletClient(net));

  await stopPrevious(loadHandoff(net.chainId, wallet));
  const stateFile = handoffPath(net.chainId, wallet);
  rmSync(stateFile, { force: true });

  const logFile = stateFile.replace(/\.json$/, ".log");
  const log = openSync(logFile, "w", 0o600);
  // The listener: a detached process of its own, so this command returns at once. Its state goes to
  // quest-handoff.json, its output to quest-handoff.log.
  const script = join(dirname(fileURLToPath(import.meta.url)), "quest-listener.ts");
  const child = spawn(process.execPath, [...process.execArgv, script, "--chain", net.name, "--account", wallet, "--timeout-ms", String(Math.round(minutes * 60_000))], {
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
    windowsHide: true,
  });
  closeSync(log);
  let exited: number | null | undefined;
  child.once("exit", (code) => (exited = code));
  child.once("error", () => (exited = -1));
  child.unref();

  let state: HandoffState | null = null;
  for (let waited = 0; waited < 5000 && exited === undefined; waited += 50) {
    const s = loadHandoff(net.chainId, wallet);
    if (s && s.pid === child.pid && s.state === "waiting") {
      state = s;
      break;
    }
    await sleep(50);
  }
  if (!state) {
    try {
      if (exited === undefined) child.kill("SIGTERM");
    } catch {}
    fail("listener_failed", `the local listener did not start (see ${logFile}) — use the fallback: setup-code, then import-link`, { logFile });
  }

  const returnUrl = returnUrlOf(state!);
  const url = handoffUrl(quest, built.code, returnUrl);
  const noOpen = bool(args, "no-open");
  const opened = noOpen ? false : await openBrowser(url);
  out({
    status: "ok",
    chain: net.name,
    wallet,
    ...accountDeployJson(account),
    scopes: built.scopes,
    ...(Object.keys(built.skipped).length ? { skipped: built.skipped } : {}),
    questUrl: quest,
    url,
    returnUrl,
    opened,
    expiresAt: state!.expiresAt,
    stateFile,
    next:
      (opened
        ? `the member's browser was opened at ${quest}: tell them to set their limits there and sign — the limits come back to you automatically. `
        : `${noOpen ? "the browser was not opened (--no-open)" : "the browser could not be opened"}: give the member the "url" to open in the browser where their wallet is, on this computer. `) +
      "Then run await-link --check every 20–30 s, and when they say it is done." +
      (account.deployed ? "" : " The agent delegation account could not be created (accountDeploy): the limits will be refused with account_not_deployed until it exists — check the agent's gas and run await-link again."),
  });
});
