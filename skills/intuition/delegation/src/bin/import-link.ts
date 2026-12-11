/**
 * Quest: import the working link(s) the member signed in their Quest profile. The member pastes a
 * "link code"; this command checks it against the stored ceilings and the chain, and stores each link
 * only if every check passes (all links of a code, or none). The skill never signs a link.
 *
 *   node delegation/run.mjs import-link --chain testnet --code quest-agent-link.v1.…
 *   node delegation/run.mjs import-link --chain testnet --code-file /path/to/code.txt
 *
 * Checks (each with its own error code, see reference/delegation.md): code version and shape; chain;
 * wallet / agent delegation account / agent equal the stored ceilings and this agent's wallet; per link:
 * delegator, delegate, authority = hash of the current, usable ceiling (which gives the scope), caveats only
 * tighten; on-chain: the account is a deployed Hybrid DeleGator owned by the wallet alone, it accepts the
 * signature (ERC-1271), and neither the link nor its ceiling is disabled. A new link replaces the current
 * one of its scope.
 */
import { existsSync, readFileSync } from "node:fs";
import { formatEther, type Address } from "viem";
import { publicClient } from "../core/client.js";
import { chainFlag, fail, main, out, parseArgs, str } from "../core/cli.js";
import { fromJson } from "../core/delegation.js";
import { resolveNetwork } from "../core/networks.js";
import { agentWalletClient } from "../core/ows.js";
import { QuestError, agentDelegationAccount, checkAccountOnChain, checkCeilingRecord, decodeLinkCode, verifyLink } from "../core/quest.js";
import { QUEST_SCOPES, loadAgentConfig, loadCeiling, loadCeilingHistory, saveLink, type CeilingRecord, type LinkRecord } from "../core/store.js";
import { SELECTOR_NAMES } from "../core/describe.js";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

main(async () => {
  const args = parseArgs();
  const net = resolveNetwork(chainFlag(args, true));
  const file = str(args, "code-file");
  if (file && !existsSync(file)) fail("bad_argument", `--code-file ${file} does not exist`);
  const code = str(args, "code") ?? (file ? readFileSync(file, "utf8") : fail("missing_argument", "--code <link code> or --code-file <path>"));

  try {
    const c = decodeLinkCode(code);
    if (c.chainId !== net.chainId) fail("wrong_chain", `the link code is for chain ${c.chainId}, session is ${net.name} (${net.chainId})`);

    // This agent: the address in agent.json must be the one the OWS wallet really holds.
    const cfg = loadAgentConfig() ?? fail("no_agent", "run provision-agent first");
    const agent = agentWalletClient(net).address;
    if (!same(agent, cfg.address)) fail("agent_mismatch", `the agent's OWS wallet is ${agent}, agent.json says ${cfg.address}`);
    if (!same(c.agent, agent)) fail("agent_mismatch", `the link code is for the agent ${c.agent}, this agent is ${agent} — in the Quest profile, paste this agent's setup code again`);

    // Stored ceiling state of that wallet.
    const wallet: Address = c.wallet;
    const current = QUEST_SCOPES.map((s) => loadCeiling(net.chainId, wallet, s)).filter((r): r is CeilingRecord => r !== null);
    if (!current.length) fail("no_ceiling", `no ceiling on record for the wallet ${wallet} on ${net.name} — the code is for another wallet, or the setup (sign-eoa --via-account) was not done here`);
    const derived = (await agentDelegationAccount(wallet)).address;
    if (!same(c.account, derived)) fail("account_mismatch", `the link code names ${c.account} as the agent delegation account; for the wallet ${wallet} it is ${derived}`);
    for (const rec of current) {
      const bad = await checkCeilingRecord(rec, net, agent);
      if (bad) fail(bad.code === "wrong_delegate" ? "agent_mismatch" : `ceiling_${bad.code}`, `stored "${rec.scope}" ceiling: ${bad.reason}`);
    }

    const client = publicClient(net);
    const acct = await checkAccountOnChain(client, derived, wallet);
    if (acct) fail(acct.code, acct.reason);

    // Every link is checked before any is stored.
    const replaced = loadCeilingHistory(net.chainId, wallet);
    const records: LinkRecord[] = [];
    for (const [i, link] of c.delegations.entries()) {
      const rec = current.find((r) => same(r.delegationHash, link.authority));
      if (!rec) {
        if (replaced.some((r) => same(r.delegationHash, link.authority)))
          fail("link_ceiling_replaced", `links[${i}] hangs from a ceiling that was signed again since — paste the current setup code in the Quest profile (setup-code) and set the limits again`);
        fail("link_unknown_ceiling", `links[${i}] does not hang from any ceiling on record for ${wallet} (authority ${link.authority})`);
      }
      if (records.some((r) => r.scope === rec!.scope)) fail("link_duplicate_scope", `the code holds two links for "${rec!.scope}"`);
      records.push(await verifyLink(client, net, link, rec!, { wallet, account: derived, agent }));
    }

    const links: Record<string, unknown> = {};
    for (const r of records) {
      const ceiling = current.find((x) => x.scope === r.scope)!;
      const ceilingMethods = (ceiling.summary.methods ?? []).map((m) => m.split("(")[0]!);
      links[r.scope] = {
        file: saveLink(r),
        hash: r.delegationHash,
        ceilingHash: r.ceilingHash,
        methods: r.summary.methods ? r.summary.methods.map((s) => SELECTOR_NAMES.get(s) ?? s) : ceilingMethods,
        cap: r.summary.capWei !== null ? formatEther(BigInt(r.summary.capWei)) : "none (the ceiling's cap applies)",
        expiresAt: r.summary.expiresAt !== null ? new Date(r.summary.expiresAt * 1000).toISOString() : null,
        ...(r.summary.notBefore !== null ? { notBefore: new Date(r.summary.notBefore * 1000).toISOString() } : {}),
        signer: fromJson(r.delegation).delegator,
      };
    }
    out({ status: "ok", chain: net.name, wallet, agent, agentDelegationAccount: derived, links, next: "run status to read the limits in force, then act with operations/delegated-write.md" });
  } catch (e) {
    if (e instanceof QuestError) fail(e.code, e.message);
    throw e;
  }
});
