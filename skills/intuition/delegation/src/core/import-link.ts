/**
 * Quest: check a link code and store its working links — the one implementation behind `import-link`
 * (the member pastes the code) and `await-link` (the Quest profile sends it to the local listener).
 *
 * Checks, each with its own error code (reference/delegation.md): code version and shape; chain; wallet /
 * agent delegation account / agent equal the stored ceilings and this agent's wallet; per link: delegator,
 * delegate, authority = hash of the current, usable ceiling (which gives the scope), caveats only tighten;
 * on-chain: the account is a deployed Hybrid DeleGator owned by the wallet alone, it accepts the signature
 * (ERC-1271), and neither the link nor its ceiling is disabled. Every link is checked before any is
 * stored: all links of a code, or none. A new link replaces the current one of its scope.
 */
import { formatEther, type Address, type PublicClient } from "viem";
import { publicClient } from "./client.js";
import { CliError, fail } from "./cli.js";
import { fromJson } from "./delegation.js";
import { SELECTOR_NAMES } from "./describe.js";
import type { Network } from "./networks.js";
import { agentWalletClient } from "./ows.js";
import { QuestError, agentDelegationAccount, checkAccountOnChain, checkCeilingRecord, decodeLinkCode, verifyLink } from "./quest.js";
import { QUEST_SCOPES, loadAgentConfig, loadCeiling, loadCeilingHistory, saveLink, type CeilingRecord, type LinkRecord, type QuestScope } from "./store.js";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type ImportLinkDeps = {
  /** Chain reads (account kind and owner, ERC-1271, disabled delegations). Default: the network's RPC. */
  client?: PublicClient;
  /** The address the agent's OWS wallet really holds. Default: read from the OWS vault. */
  agentAddress?: () => Address;
  /** `await-link`: the wallet this handoff was opened for; a code for another wallet is refused. */
  expectWallet?: Address;
};

export type ImportedLink = {
  file: string;
  hash: string;
  ceilingHash: string;
  methods: string[];
  cap: string;
  expiresAt: string | null;
  notBefore?: string;
  signer: Address;
};

export type ImportedLinks = {
  chain: string;
  wallet: Address;
  agent: Address;
  agentDelegationAccount: Address;
  scopes: QuestScope[];
  links: Partial<Record<QuestScope, ImportedLink>>;
};

/** Throws `CliError` or `QuestError` (both carry `code` and a message for the member). */
export async function importLinkCode(net: Network, code: string, deps: ImportLinkDeps = {}): Promise<ImportedLinks> {
  const c = decodeLinkCode(code);
  if (c.chainId !== net.chainId) fail("wrong_chain", `the link code is for chain ${c.chainId}, session is ${net.name} (${net.chainId})`);

  // This agent: the address in agent.json must be the one the OWS wallet really holds.
  const cfg = loadAgentConfig() ?? fail("no_agent", "run provision-agent first");
  const agent = (deps.agentAddress ?? (() => agentWalletClient(net).address))();
  if (!same(agent, cfg.address)) fail("agent_mismatch", `the agent's OWS wallet is ${agent}, agent.json says ${cfg.address}`);
  if (!same(c.agent, agent)) fail("agent_mismatch", `the link code is for the agent ${c.agent}, this agent is ${agent} — in the Quest profile, paste this agent's setup code again`);

  // Stored ceiling state of that wallet.
  const wallet: Address = c.wallet;
  if (deps.expectWallet && !same(wallet, deps.expectWallet))
    fail("wallet_mismatch", `the link code is for the wallet ${wallet}; the agent is waiting for the limits of ${deps.expectWallet} — connect that wallet in the Quest profile`);
  const current = QUEST_SCOPES.map((s) => loadCeiling(net.chainId, wallet, s)).filter((r): r is CeilingRecord => r !== null);
  if (!current.length) fail("no_ceiling", `no ceiling on record for the wallet ${wallet} on ${net.name} — the code is for another wallet, or the setup (sign-eoa --via-account) was not done here`);
  const derived = (await agentDelegationAccount(wallet)).address;
  if (!same(c.account, derived)) fail("account_mismatch", `the link code names ${c.account} as the agent delegation account; for the wallet ${wallet} it is ${derived}`);
  for (const rec of current) {
    const bad = await checkCeilingRecord(rec, net, agent);
    if (bad) fail(bad.code === "wrong_delegate" ? "agent_mismatch" : `ceiling_${bad.code}`, `stored "${rec.scope}" ceiling: ${bad.reason}`);
  }

  const client = deps.client ?? publicClient(net);
  const acct = await checkAccountOnChain(client, derived, wallet);
  if (acct) fail(acct.code, acct.reason);

  // Every link is checked before any is stored.
  const replaced = loadCeilingHistory(net.chainId, wallet);
  const records: LinkRecord[] = [];
  for (const [i, link] of c.delegations.entries()) {
    const rec = current.find((r) => same(r.delegationHash, link.authority));
    if (!rec) {
      if (replaced.some((r) => same(r.delegationHash, link.authority)))
        fail("link_ceiling_replaced", `links[${i}] hangs from a ceiling that was signed again since — open the Quest profile with the current setup (await-link, or setup-code) and set the limits again`);
      fail("link_unknown_ceiling", `links[${i}] does not hang from any ceiling on record for ${wallet} (authority ${link.authority})`);
    }
    if (records.some((r) => r.scope === rec!.scope)) fail("link_duplicate_scope", `the code holds two links for "${rec!.scope}"`);
    records.push(await verifyLink(client, net, link, rec!, { wallet, account: derived, agent }));
  }

  const links: Partial<Record<QuestScope, ImportedLink>> = {};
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
  return { chain: net.name, wallet, agent, agentDelegationAccount: derived, scopes: records.map((r) => r.scope), links };
}

/** `{code, reason}` of a refusal of `importLinkCode`, or null when the error is not one (RPC down, a bug). */
export function importRefusal(e: unknown): { code: string; reason: string } | null {
  return e instanceof CliError || e instanceof QuestError ? { code: e.code, reason: e.message } : null;
}
