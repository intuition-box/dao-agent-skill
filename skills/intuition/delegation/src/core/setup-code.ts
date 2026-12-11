/**
 * Quest setup code: every current, still-usable ceiling of a wallet, in the one-line form the member
 * pastes in their Quest profile. Built from the stored ceilings each time, after re-checking them.
 */
import { getAddress, type Address, type PublicClient } from "viem";
import { fail, needAddress, str, type Args } from "./cli.js";
import { fromJson } from "./delegation.js";
import type { Network } from "./networks.js";
import { agentDelegationAccount, encodeSetupCode, toCodeDelegation } from "./quest.js";
import { QUEST_SCOPES, listAccounts, loadCeiling, loadCeilingHistory, type QuestScope } from "./store.js";
import { ceilingGate } from "./verify.js";

export async function currentSetupCode(client: PublicClient, net: Network, wallet: Address, agent: Address) {
  const account = (await agentDelegationAccount(wallet)).address;
  const scopes: QuestScope[] = [];
  const skipped: Record<string, string> = {};
  const ceilings = [];
  for (const scope of QUEST_SCOPES) {
    const rec = loadCeiling(net.chainId, wallet, scope);
    if (!rec) continue;
    const bad = await ceilingGate(client, net, rec, agent);
    if (bad) {
      skipped[scope] = `${bad.code}: ${bad.reason}`;
      continue;
    }
    scopes.push(scope);
    ceilings.push(toCodeDelegation(fromJson(rec.delegation)));
  }
  if (!ceilings.length)
    fail("no_ceiling", `no usable ceiling for ${wallet} on ${net.name} — run the Quest agent setup (sign-eoa --via-account) first`, Object.keys(skipped).length ? { skipped } : {});
  return { code: encodeSetupCode({ chainId: net.chainId, wallet, agent, account, ceilings }), account, scopes, skipped };
}

/** The member's wallet a Quest command is about: `--account`, or the only wallet with ceilings on this chain. */
export function questWallet(args: Args, net: Network): Address {
  if (str(args, "account")) return needAddress(args, "account");
  const withCeilings = listAccounts(net.chainId).filter((a) => loadCeilingHistory(net.chainId, a).length > 0);
  if (!withCeilings.length) fail("no_ceiling", `no ceiling on record on ${net.name} — run the Quest agent setup (sign-eoa --via-account) first`);
  if (withCeilings.length > 1) fail("missing_argument", `several wallets have ceilings on ${net.name} — pass --account <user wallet>`, { accounts: withCeilings.map((a) => getAddress(a)) });
  return getAddress(withCeilings[0]!);
}
