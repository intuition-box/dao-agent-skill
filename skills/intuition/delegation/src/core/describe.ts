/**
 * Plain-language description + safety check of a delegation, decoded from the caveats that are actually
 * signed — never from the flags or settings that produced them. Shown to the user before they sign.
 */
import { formatEther, getAddress, toFunctionSelector, type Address } from "viem";
import type { Delegation } from "./delegation.js";
import { FRAMEWORK } from "./networks.js";
import { CREATE_FOR_METHODS, CREATE_METHODS, POSITION_METHODS } from "./scopes.js";

const E = FRAMEWORK.enforcers;
/** 4-byte selector → MultiVault function name, for every method a scope can allow. */
export const SELECTOR_NAMES = new Map<string, string>(
  [...POSITION_METHODS, ...CREATE_METHODS, ...CREATE_FOR_METHODS].map((m) => [toFunctionSelector(`function ${m}`) as string, m.split("(")[0]!] as const),
);
/** Methods whose first argument decides who gets the value: they must be pinned to the user. */
const MUST_PIN = new Set(["deposit", "depositBatch", "redeem", "redeemBatch", "createAtomsFor", "createTriplesFor"]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const date = (unix: bigint) => new Date(Number(unix) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

export type Description = { lines: string[]; problems: string[] };

/**
 * `ctx.via` set = Quest ceiling mode: the delegation must be granted to that agent delegation account
 * (derived by the caller from the wallet) and MUST carry a redeemer restriction naming exactly the agent.
 * Without `via` the delegation must be granted to the agent directly, as before.
 */
export function describeDelegation(d: Delegation, ctx: { account: Address; agent: Address; multiVault: Address; via?: Address }): Description {
  const lines: string[] = [];
  const problems: string[] = [];
  const name = (a: string) =>
    same(a, ctx.multiVault) ? "the Intuition MultiVault" : same(a, ctx.agent) ? "the agent's wallet" : same(a, ctx.account) ? "your wallet" : a;

  if (ctx.via) {
    if (same(ctx.via, ctx.agent) || same(ctx.via, ctx.account)) problems.push("the agent delegation account cannot be the agent's wallet or your wallet");
    if (!same(d.delegate, ctx.via)) problems.push(`it is granted to ${d.delegate}, not to your agent delegation account ${ctx.via}`);
  } else if (!same(d.delegate, ctx.agent)) problems.push(`it is granted to ${d.delegate}, not to the agent ${ctx.agent}`);
  if (!same(d.delegator, ctx.account)) problems.push(`it is signed for ${d.delegator}, not your wallet ${ctx.account}`);
  if (!same(d.authority, FRAMEWORK.rootAuthority)) problems.push("it is not a root delegation");
  if (!d.caveats.length) problems.push("it has NO restrictions at all");

  let targets: string[] = [];
  let methods: string[] | null = null;
  let pinned: string | null = null;
  let plainTransferOnly = false;
  let total: bigint | null = null;
  let periodic: { amount: bigint; seconds: bigint } | null = null;
  let until: bigint | null = null;
  let redeemers: string[] | null = null;

  for (const c of d.caveats) {
    const t = c.terms.slice(2);
    if (same(c.enforcer, E.allowedTargets)) targets = (t.match(/.{40}/g) ?? []).map((x) => getAddress("0x" + x));
    else if (same(c.enforcer, E.allowedMethods)) methods = (t.match(/.{8}/g) ?? []).map((x) => SELECTOR_NAMES.get(`0x${x}`) ?? `unknown function 0x${x}`);
    else if (same(c.enforcer, E.allowedCalldata)) {
      const start = BigInt("0x" + t.slice(0, 64));
      const who = "0x" + t.slice(64 + 24, 64 + 64);
      if (start !== 4n || t.length !== 128) problems.push("an argument restriction has an unexpected shape");
      pinned = getAddress(who);
    } else if (same(c.enforcer, E.exactCalldata)) {
      if (t.length === 0) plainTransferOnly = true;
      else problems.push("an exact-call restriction has unexpected content");
    } else if (same(c.enforcer, E.nativeTokenTransferAmount)) total = BigInt("0x" + t);
    else if (same(c.enforcer, E.nativeTokenPeriodTransfer)) periodic = { amount: BigInt("0x" + t.slice(0, 64)), seconds: BigInt("0x" + t.slice(64, 128)) };
    else if (same(c.enforcer, E.timestamp)) until = BigInt("0x" + t.slice(32, 64));
    else if (ctx.via && same(c.enforcer, E.redeemer)) {
      if (redeemers !== null) problems.push("the restriction on who can use it appears twice");
      if (t.length === 0 || t.length % 40 !== 0) problems.push("the restriction on who can use it has an unexpected shape");
      redeemers = (t.match(/.{40}/g) ?? []).map((x) => getAddress("0x" + x));
    } else problems.push(`unknown restriction ${c.enforcer}`);
  }

  if (ctx.via) {
    lines.push(`This permission goes to your agent delegation account ${ctx.via} — an account only your wallet owns — not to the agent directly.`);
    if (redeemers === null) problems.push("it does NOT restrict who can use it to the agent's key");
    else if (redeemers.length !== 1 || !same(redeemers[0]!, ctx.agent)) problems.push(`it can be used by ${redeemers.join(", ") || "nobody"}, not only by the agent ${ctx.agent}`);
    else lines.push(`Only the agent's key (${ctx.agent}) can use it.`);
    lines.push("The day-to-day limits are then set from your Quest profile. They can only be tighter than the limits below.");
  }

  if (!targets.length) problems.push("it doesn't restrict which contract the agent may call");
  const onMultiVault = targets.length === 1 && same(targets[0]!, ctx.multiVault);
  const toAgentOnly = targets.length === 1 && same(targets[0]!, ctx.agent);

  if (onMultiVault) {
    if (!methods?.length) problems.push("it doesn't restrict which MultiVault functions may be called");
    else {
      lines.push(`The agent may call ${name(targets[0]!)}: ${methods.join(", ")}.`);
      if (methods.some((m) => m.startsWith("unknown"))) problems.push("it allows an unknown function");
      if (methods.some((m) => MUST_PIN.has(m))) {
        if (!pinned) problems.push("deposits / withdrawals / creations are NOT locked to your wallet");
        else if (!same(pinned, ctx.account)) problems.push(`deposits / withdrawals / creations go to ${pinned}, not your wallet`);
        else if (methods.some((m) => m.startsWith("create")))
          lines.push("Atoms and claims it creates are credited to YOUR wallet.");
        else {
          lines.push("Shares and withdrawn TRUST can only go to YOUR wallet.");
          if (methods.some((m) => m.startsWith("redeem"))) lines.push("Withdrawals have no limit, but they always pay YOUR wallet.");
        }
      } else lines.push("Atoms and claims it creates are registered as created by your wallet.");
    }
    lines.push(total === null ? "Spending limit: NONE — it could spend your whole balance this way, until it expires or you revoke." : `Spending limit: at most ${formatEther(total)} TRUST in total.`);
  } else if (toAgentOnly) {
    if (!plainTransferOnly) problems.push("payments to the agent aren't limited to plain transfers");
    if (!periodic) problems.push("payments to the agent have no per-period limit");
    else lines.push(`Gas refill: the agent may send itself at most ${formatEther(periodic.amount)} TRUST every ${Number(periodic.seconds) / 86400} days, from your wallet — nothing else.`);
  } else if (targets.length) problems.push(`it lets the agent call or pay ${targets.map(name).join(", ")}`);

  lines.push(until === null || until === 0n ? "Expiry: NEVER — only revoking stops it." : `Expiry: ${date(until)}.`);
  return { lines, problems };
}
