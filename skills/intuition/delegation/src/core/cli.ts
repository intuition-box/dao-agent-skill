import { createInterface } from "node:readline/promises";
import { parseEther, formatEther, isAddress, getAddress, type Address } from "viem";

export type Args = { pos: string[]; flags: Record<string, string | true> };

/** Flags that never take a value, so `--yes foo` can't swallow the next token. */
const BOOLEAN_FLAGS = new Set(["dry-run", "all", "yes", "no-gas", "no-open", "install", "revoke-previous", "check", "decline", "revoke", "all-new", "none"]);

export function parseArgs(argv = process.argv.slice(2)): Args {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(k) && next !== undefined && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

/** Repeated flags (`--atom a --atom b`) collapse in parseArgs; this reads them all from argv. */
export function multiFlag(name: string, argv = process.argv.slice(2)): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) out.push(argv[++i]!);
    else if (argv[i]!.startsWith(`--${name}=`)) out.push(argv[i]!.slice(name.length + 3));
  }
  return out;
}

export const str = (a: Args, k: string): string | undefined => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
export const bool = (a: Args, k: string): boolean => a.flags[k] === true || a.flags[k] === "true";

export class CliError extends Error {
  constructor(
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const fail = (code: string, message: string, extra: Record<string, unknown> = {}): never => {
  throw new CliError(code, message, extra);
};

/** Not an error: the command can't go on until the user does something. Printed as `status: "action_required"`. */
export class ActionRequired extends Error {
  constructor(
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** One JSON object on stdout per result — the machine-readable contract for agents. */
export function out(obj: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
}

/** Human progress goes to stderr so stdout stays parseable. */
export const log = (msg: string) => process.stderr.write(msg + "\n");

/**
 * Commands the user runs themselves (sign-eoa, revoke) speak in sentences when their output is a terminal;
 * when an agent runs them (piped output) they keep the one-JSON-object contract.
 */
let human = false;
export const speakToHumans = () => {
  human = Boolean(process.stdout.isTTY);
  return human;
};
export const say = (msg: string) => process.stdout.write(msg + "\n");

export async function main(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e: any) {
    if (e instanceof ActionRequired) {
      if (human) say(`\n▸ ${e.message}`);
      else out({ status: "action_required", code: e.code, reason: e.message, ...e.extra });
      return;
    }
    const reason = e instanceof CliError ? e.message : (e?.shortMessage ?? e?.message ?? String(e));
    if (human) say(`\n✗ ${e instanceof CliError && e.code === "cancelled" ? "Cancelled" : "Stopped"}: ${reason}`);
    else if (e instanceof CliError) out({ status: "error", code: e.code, reason: e.message, ...e.extra });
    else out({ status: "error", code: "unexpected", reason });
    process.exitCode = 1;
  }
}

export function needAddress(a: Args, k: string): Address {
  const v = str(a, k);
  if (!v || !isAddress(v)) fail("bad_argument", `--${k} must be an address`);
  return getAddress(v!);
}

/** Decimal TRUST amount → wei. Rejects negatives, NaN, and more than 18 decimals. */
export function parseTrust(v: string, label: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(v.trim())) fail("bad_argument", `${label} must be a decimal TRUST amount (e.g. 0.5), got "${v}"`);
  return parseEther(v.trim());
}

export const fmt = (wei: bigint) => formatEther(wei);

/** Non-negative integer flag (wei amounts, curve ids). */
export function uintFlag(a: Args, k: string): bigint | undefined {
  const v = str(a, k);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) fail("bad_argument", `--${k} must be a non-negative integer, got "${v}"`);
  return BigInt(v);
}

/**
 * Writes must name the network explicitly: an agent in a testnet session that forgets the flag must not
 * act on mainnet. Read-only commands default to mainnet.
 */
export function chainFlag(a: Args, write: boolean): string | undefined {
  const v = str(a, "chain");
  if (write && !v) fail("missing_argument", "--chain mainnet|testnet is required for this command (use the network the user chose for the session)");
  return v;
}

export const isTty = () => Boolean(process.stdin.isTTY && process.stderr.isTTY);

/** Ask on the terminal (stderr). Only used when a human runs the script (B3 setup). */
export async function ask(question: string, fallback?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const a = (await rl.question(fallback !== undefined ? `${question} [${fallback}] ` : `${question} `)).trim();
    return a || fallback || "";
  } finally {
    rl.close();
  }
}

/**
 * Read a secret from the terminal without echoing it. TTY only — refuses when stdin is a pipe, so an
 * agent cannot feed a key in. The value is never logged.
 */
export async function askSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY) fail("needs_terminal", "this step reads your private key from a terminal prompt — run it yourself in a terminal");
  process.stderr.write(question + " ");
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(value.trim());
        }
        if (c === "\u0003") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return reject(new CliError("cancelled", "cancelled"));
        }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

export async function confirm(question: string): Promise<boolean> {
  const a = (await ask(`${question} (yes/no)`, "no")).toLowerCase();
  return a === "y" || a === "yes";
}
