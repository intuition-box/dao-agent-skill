/**
 * Quest: print the setup code again — the one line the member pastes in their Quest profile. It is
 * rebuilt from the stored ceilings (after re-checking them) and saved next to them.
 *
 *   node delegation/run.mjs setup-code --chain testnet [--account 0x<user wallet>]
 *
 * Without --account it uses the only wallet that has ceilings on this chain.
 */
import { getAddress, type Address } from "viem";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, needAddress, out, parseArgs, str } from "../core/cli.js";
import { resolveNetwork } from "../core/networks.js";
import { currentSetupCode } from "../core/setup-code.js";
import { listAccounts, loadAgentConfig, loadCeilingHistory, saveSetupCode } from "../core/store.js";

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const agent = (loadAgentConfig() ?? fail("no_agent", "run provision-agent first")).address;
  let wallet: Address;
  if (str(args, "account")) wallet = needAddress(args, "account");
  else {
    const withCeilings = listAccounts(net.chainId).filter((a) => loadCeilingHistory(net.chainId, a).length > 0);
    if (!withCeilings.length) fail("no_ceiling", `no ceiling on record on ${net.name} — run the Quest agent setup (sign-eoa --via-account) first`);
    if (withCeilings.length > 1) fail("missing_argument", `several wallets have ceilings on ${net.name} — pass --account <user wallet>`, { accounts: withCeilings.map((a) => getAddress(a)) });
    wallet = getAddress(withCeilings[0]!);
  }
  const built = await currentSetupCode(publicClient(net), net, wallet, agent);
  out({
    status: "ok",
    chain: net.name,
    chainId: net.chainId,
    wallet,
    agent,
    agentDelegationAccount: built.account,
    scopes: built.scopes,
    ...(Object.keys(built.skipped).length ? { skipped: built.skipped } : {}),
    setupCode: built.code,
    setupCodeFile: saveSetupCode(net.chainId, wallet, built.code),
    next: "show the setup code to the member on one line; they paste it in their Quest profile, set the limits there, and paste the link code back",
  });
});
