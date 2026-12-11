/**
 * Quest variant end-to-end: ceilings signed with `sign-eoa --via-account`, setup code, the agent
 * delegation account deployed and a link code produced the way the Quest app does (wallet ECDSA over the
 * DelegationManager digest), `import-link` and its refusals, agent actions through the chain
 * [working link, ceiling], on-chain redeemer check, link cap / expiry, revocation of the ceiling.
 * Fork only (needs time travel and a locally known user key):
 *
 *   anvil --fork-url https://rpc.intuition.systems/http --chain-id 1155 --hardfork prague
 *   node --import tsx test/e2e-quest.ts
 */
import * as ows from "@open-wallet-standard/core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWalletClient, encodeFunctionData, http, parseEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, serializeSignature, sign } from "viem/accounts";
import { hybridAbi, multiVaultAbi } from "../src/core/abi.js";
import { delegationDigest, delegationHash, permissionContext, redeemCalldata, type Caveat, type Delegation } from "../src/core/delegation.js";
import { hybridAccount } from "../src/core/hybrid.js";
import { FRAMEWORK, resolveNetwork } from "../src/core/networks.js";
import { QUEST_ACCOUNT_SALT, agentDelegationAccount, decodeSetupCode, encodeLinkCode, toCodeDelegation } from "../src/core/quest.js";
import { POSITION_METHODS, caveat } from "../src/core/scopes.js";
import { LIVE, check, done, fork, isolatedEnv, run } from "./harness.js";

if (LIVE) throw new Error("e2e-quest is fork-only");
const RPC = process.env.E2E_RPC ?? "http://127.0.0.1:8545";
const CHAIN = process.env.E2E_CHAIN ?? "mainnet";
const net = resolveNetwork(CHAIN);
const env = isolatedEnv({ INTUITION_RPC_URL: RPC, INTUITION_CHAIN: CHAIN });
const f = fork(RPC, net.chain);
const chainNow = async () => Number((await f.client.getBlock({ blockTag: "latest" })).timestamp);

console.log(`Quest e2e on ${CHAIN} via ${RPC}`);

// 0. agent + user ---------------------------------------------------------------------------------
const prov = run(env, "provision-agent");
const agent = prov.agent as Address;
await f.fund(agent, "1");
const pk = generatePrivateKey();
const userAcct = privateKeyToAccount(pk);
const user = userAcct.address;
ows.importWalletPrivateKey("sign-me", pk.slice(2), undefined, env.OWS_VAULT_PATH);
await f.fund(user, "20");
const { address: account, factoryData } = await agentDelegationAccount(user);
console.log(`  user ${user}\n  agent ${agent}\n  agent delegation account ${account}`);

const viaKit = await hybridAccount(f.client as any, user, QUEST_ACCOUNT_SALT);
check("the derived account is the kit's Hybrid smart account for the Quest salt", viaKit.address.toLowerCase() === account.toLowerCase() && viaKit.factoryData === factoryData, viaKit);
const b2 = await hybridAccount(f.client as any, user);
check("…and is not the wallet's B2 smart account", b2.address.toLowerCase() !== account.toLowerCase(), b2.address);

// 1. ceilings -----------------------------------------------------------------------------------------
const wrong = run(env, "sign-eoa", "--wallet", "sign-me", "--via-account", b2.address, "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "365", "--no-gas", "--yes");
check("sign-eoa refuses an agent delegation account that is not the wallet's", wrong.status === "error" && wrong.code === "account_mismatch" && wrong.expected === account, wrong);
check("…before anything is upgraded or stored", ((await f.client.getCode({ address: user })) ?? "0x") === "0x" && !existsSync(join(env.INTUITION_HOME, "delegations")));

const signed = run(env, "sign-eoa", "--wallet", "sign-me", "--via-account", account, "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "365", "--gas-amount", "0.5", "--gas-days", "7", "--yes");
check("sign-eoa --via-account upgrades the wallet and signs 2 ceilings + the direct gas refill", signed.status === "ok" && signed.upgrade?.upgraded === true && signed.delegations?.positions?.ceiling === true && signed.delegations?.create?.ceiling === true && signed.delegations?.gas && !signed.delegations.gas.ceiling, signed);
const dir = join(env.INTUITION_HOME, "delegations", String(net.chainId), user.toLowerCase());
check("ceilings are stored apart from direct delegations", existsSync(join(dir, "ceiling-positions.json")) && existsSync(join(dir, "ceiling-create.json")) && existsSync(join(dir, "gas.json")) && !existsSync(join(dir, "positions.json")) && !existsSync(join(dir, "create.json")));
const ceilingRec = (scope: string) => JSON.parse(readFileSync(join(dir, `ceiling-${scope}.json`), "utf8"));
const setup = decodeSetupCode(signed.setupCode);
check("the setup code names the wallet, the agent, the account and both ceilings", setup.chainId === net.chainId && setup.wallet === user && setup.agent === agent && setup.account === account && setup.delegations.length === 2, setup);
const [ceilPos, ceilCreate] = setup.delegations as [Delegation, Delegation];
check("each ceiling is wallet → account, root, redeemer last = the agent", setup.delegations.every((d) => d.delegator === user && d.delegate === account && d.authority === FRAMEWORK.rootAuthority && d.caveats.at(-1)!.enforcer === FRAMEWORK.enforcers.redeemer && d.caveats.at(-1)!.terms.toLowerCase() === agent.toLowerCase()), setup.delegations);
check("the setup code's ceilings are the stored ones", delegationHash(ceilPos).toLowerCase() === ceilingRec("positions").delegationHash.toLowerCase() && delegationHash(ceilCreate).toLowerCase() === ceilingRec("create").delegationHash.toLowerCase());
check("the setup code is saved for the agent", readFileSync(signed.setupCodeFile, "utf8").trim() === signed.setupCode, signed.setupCodeFile);
const again = run(env, "setup-code");
check("setup-code prints the same code again", again.status === "ok" && again.setupCode === signed.setupCode && again.agentDelegationAccount === account && again.scopes?.length === 2, again);

// 2. no link yet -------------------------------------------------------------------------------------
const label = `intuition-skill-quest-e2e-${Date.now()}`;
const early = run(env, "create-atoms", "--account", user, "--atom", label, "--dry-run");
check("acting with a ceiling but no working link asks for the link code", early.status === "action_required" && early.code === "link_required" && early.agentDelegationAccount === account, early);

// 3. what the Quest app does: deploy the account, sign the links with the wallet --------------------
const mkLink = async (ceiling: Delegation, caveats: Caveat[], over: Partial<Delegation> = {}, key: Hex = pk): Promise<Delegation> => {
  const d: Delegation = { delegate: agent, delegator: account, authority: delegationHash(ceiling), caveats, salt: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)), signature: "0x", ...over };
  d.signature = serializeSignature(await sign({ hash: delegationDigest(d, net.chainId), privateKey: key }));
  return d;
};
const codeOf = (links: Delegation[], over: Record<string, unknown> = {}) => encodeLinkCode({ chainId: net.chainId, wallet: user, agent, account, links: links.map(toCodeDelegation), ...over } as any);
const importCode = (code: string) => run(env, "import-link", "--code", code);
const now0 = await chainNow();
const linkPos = await mkLink(ceilPos, [caveat.allowedMethods(POSITION_METHODS), caveat.totalValueCap(parseEther("2")), caveat.expiresAt(now0 + 30 * 86400)]);
const linkCreate = await mkLink(ceilCreate, [caveat.totalValueCap(parseEther("0.5")), caveat.expiresAt(now0 + 30 * 86400)]);

const undeployed = importCode(codeOf([linkPos, linkCreate]));
check("import-link refuses while the agent delegation account is not deployed", undeployed.status === "error" && undeployed.code === "account_not_deployed", undeployed);

const userW = createWalletClient({ account: userAcct, chain: net.chain, transport: http(RPC) });
const deployTx = await userW.sendTransaction({ account: userAcct, chain: net.chain, to: FRAMEWORK.simpleFactory, data: factoryData });
await f.client.waitForTransactionReceipt({ hash: deployTx });
const owner = await f.client.readContract({ address: account, abi: hybridAbi, functionName: "owner" });
check("the account deploys at the derived address, owned by the (7702-upgraded) wallet, no passkey", owner === user && (await f.client.readContract({ address: account, abi: hybridAbi, functionName: "getKeyIdHashesCount" })) === 0n, owner);

// 4. import-link refusals ---------------------------------------------------------------------------
const refused = async (label: string, code: string, expected: string, e: Record<string, string> = env) => {
  const r = run(e, "import-link", "--code", code);
  check(`import-link refuses ${label} (${expected})`, r.status === "error" && r.code === expected, r);
};
const stranger = generatePrivateKey();
await refused("a setup code", signed.setupCode, "wrong_code_type");
await refused("a cut code", codeOf([linkPos]).slice(0, -30), "bad_link_code");
await refused("another chain's code", codeOf([linkPos], { chainId: net.chainId === 1155 ? 13579 : 1155 }), "wrong_chain");
await refused("another agent's code", codeOf([linkPos], { agent: user }), "agent_mismatch");
await refused("a code for a wallet without ceilings here", codeOf([linkPos], { wallet: agent }), "no_ceiling");
await refused("a wrong agent delegation account", codeOf([linkPos], { account: b2.address }), "account_mismatch");
await refused("a link signed by another key", codeOf([await mkLink(ceilPos, [], {}, stranger)]), "link_bad_signature");
await refused("a link whose content was changed after signing", codeOf([{ ...linkPos, caveats: [caveat.totalValueCap(parseEther("4"))] }]), "link_bad_signature");
await refused("a link from another delegator", codeOf([await mkLink(ceilPos, [], { delegator: user })]), "link_wrong_delegator");
await refused("a link to another delegate", codeOf([await mkLink(ceilPos, [], { delegate: user })]), "link_wrong_delegate");
await refused("a link under an unknown ceiling", codeOf([await mkLink(ceilPos, [], { authority: FRAMEWORK.rootAuthority })]), "link_unknown_ceiling");
await refused("a link that adds methods", codeOf([await mkLink(ceilPos, [caveat.allowedMethods(["createAtoms(bytes[],uint256[])"])])]), "link_widens_methods");
await refused("a link with another enforcer", codeOf([await mkLink(ceilPos, [caveat.allowedTargets([agent])])]), "link_bad_caveat");
await refused("a link with a repeated enforcer", codeOf([await mkLink(ceilPos, [caveat.totalValueCap(1n), caveat.totalValueCap(2n)])]), "link_bad_caveat");
await refused("two links for one scope", codeOf([linkPos, await mkLink(ceilPos, [])]), "link_duplicate_scope");
await refused("an already expired link", codeOf([await mkLink(ceilPos, [caveat.expiresAt(now0 - 10)])]), "link_expired");
await refused("a good link next to a bad one", codeOf([linkCreate, await mkLink(ceilPos, [], {}, stranger)]), "link_bad_signature");
check("…and stores nothing from a refused code", !existsSync(join(dir, "link-create.json")) && !existsSync(join(dir, "link-positions.json")));

// 5. import, status ---------------------------------------------------------------------------------
writeFileSync(join(env.INTUITION_HOME, "code.txt"), codeOf([linkPos, linkCreate]) + "\n");
const imported = run(env, "import-link", "--code-file", join(env.INTUITION_HOME, "code.txt"));
check("import-link stores both links", imported.status === "ok" && imported.links?.positions?.cap === "2" && imported.links?.create?.cap === "0.5" && existsSync(join(dir, "link-positions.json")) && existsSync(join(dir, "link-create.json")), imported);
const st = run(env, "status");
const q = st.accounts?.[0]?.quest;
check("status shows ceiling, link and the limit in force (the link's)", q?.agentDelegationAccount === account && q?.scopes?.positions?.ceiling?.state === "active" && q.scopes.positions.ceiling.cap.total === "5" && q.scopes.positions.link?.state === "active" && q.scopes.positions.inForce?.state === "active" && q.scopes.positions.inForce.capLeft === "2" && q.scopes.positions.inForce.capSetBy === "link" && q.scopes.positions.inForce.expirySetBy === "link" && q.scopes.positions.ceiling.redeemer === agent, q);
check("status still shows the direct gas refill", st.accounts?.[0]?.delegations?.gas?.state === "active" && st.accounts[0].delegatorKind === "7702-delegator", st.accounts?.[0]);

// 6. agent actions through [link, ceiling] ------------------------------------------------------------
const atom = run(env, "create-atoms", "--account", user, "--atom", label);
check("create-atoms succeeds through the chain, as the user's wallet", atom.status === "success" && atom.creator === user && atom.via === "agent-delegation-account" && atom.delegator === user, atom);
const termId = atom.termIds?.[0] as Hex;
const dep = run(env, "deposit", "--account", user, "--term", termId, "--assets", "1");
check("deposit succeeds", dep.status === "success" && dep.receiver === user, dep);
const shares = await f.client.readContract({ address: net.multiVault, abi: multiVaultAbi, functionName: "maxRedeem", args: [user, termId, 1n] }).catch(() => 0n);
check("shares credited to the user's wallet", shares > 0n, shares);
const st2 = run(env, "status").accounts?.[0]?.quest?.scopes?.positions;
check("each cap counts on its own: 1 spent on the link and on the ceiling", st2?.link?.cap?.spent === "1" && st2?.ceiling?.cap?.spent === "1" && st2?.inForce?.capLeft === "1", st2);
const over = run(env, "deposit", "--account", user, "--term", termId, "--assets", "1.5", "--dry-run");
check("a deposit above the link's cap is refused before sending", over.status === "error" && over.code === "cap_exceeded" && over.limit === "link", over);
const wd = run(env, "withdraw", "--account", user, "--term", termId, "--all");
check("withdraw --all succeeds, TRUST back to the user", wd.status === "success" && wd.receiver === user, wd);

// 7. on-chain guarantees -------------------------------------------------------------------------------
const mk = (fn: string, args: unknown[]) => encodeFunctionData({ abi: multiVaultAbi, functionName: fn as any, args: args as any });
const sim = async (from: Address, chain: Delegation[], target: Address, value: bigint, data: Hex) => {
  try {
    await f.client.call({ account: from, to: FRAMEWORK.delegationManager, data: redeemCalldata(permissionContext(chain), target, value, data) });
    return "ok";
  } catch (e: any) {
    return String(e?.shortMessage ?? e?.message ?? e);
  }
};
const okCall = mk("deposit", [user, termId, 1n, 0n]);
check("sanity: the agent's chain simulates", (await sim(agent, [linkPos, ceilPos], net.multiVault, parseEther("0.1"), okCall)) === "ok");
const thief = privateKeyToAccount(stranger).address;
await f.fund(thief, "1");
const linkToThief = await mkLink(ceilPos, [], { delegate: thief });
const stolen = await sim(thief, [linkToThief, ceilPos], net.multiVault, parseEther("0.1"), okCall);
check("even a wallet-signed link to another key can't use the ceiling (redeemer)", /RedeemerEnforcer/.test(stolen), stolen);
const direct = await sim(agent, [ceilPos], net.multiVault, parseEther("0.1"), okCall);
check("the agent can't redeem the ceiling without a link", direct !== "ok", direct);
const notAgent = await sim(user, [linkPos, ceilPos], net.multiVault, parseEther("0.1"), okCall);
check("nobody but the agent can redeem the agent's chain", notAgent !== "ok", notAgent);
const toAgent = await sim(agent, [linkPos, ceilPos], net.multiVault, parseEther("0.1"), mk("deposit", [agent, termId, 1n, 0n]));
check("the ceiling's receiver pin still holds through the chain", /AllowedCalldataEnforcer/.test(toAgent), toAgent);
const overLink = await sim(agent, [linkPos, ceilPos], net.multiVault, parseEther("1.5"), okCall);
check("the link's cap holds on-chain", /allowance-exceeded/.test(overLink), overLink);
const loose = await mkLink(ceilPos, []);
const overCeiling = await sim(agent, [loose, ceilPos], net.multiVault, parseEther("4.5"), okCall);
check("the ceiling's cap holds under a link without a cap", /allowance-exceeded/.test(overCeiling), overCeiling);
const crossScope = await sim(agent, [linkPos, ceilPos], net.multiVault, parseEther("0.2"), mk("createAtoms", [[`0x${Buffer.from(label + "x").toString("hex")}`], [parseEther("0.2")]]));
check("a positions chain can't create", /AllowedMethodsEnforcer/.test(crossScope), crossScope);

// 8. tighter link replaces the current one; link expiry ----------------------------------------------
const depositOnly = await mkLink(ceilPos, [caveat.allowedMethods(POSITION_METHODS.slice(0, 2)), caveat.totalValueCap(parseEther("1")), caveat.expiresAt((await chainNow()) + 7 * 86400)]);
const re = importCode(codeOf([depositOnly]));
check("a new link code replaces the positions link only", re.status === "ok" && Object.keys(re.links ?? {}).join() === "positions" && JSON.stringify(re.links.positions.methods) === JSON.stringify(["deposit", "depositBatch"]), re);
run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.2");
const noRedeem = run(env, "withdraw", "--account", user, "--term", termId, "--all", "--dry-run");
check("a method the link removed is outside the grant", noRedeem.status === "error" && noRedeem.code === "simulation_failed" && /AllowedMethodsEnforcer/.test(noRedeem.reason ?? ""), noRedeem);
await f.warp(8 * 86400);
const expired = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
check("an expired link is refused by the authority gate", expired.status === "error" && expired.code === "authority_link_expired", expired);
const stExp = run(env, "status").accounts?.[0]?.quest?.scopes?.positions;
check("status says which one stopped: link expired, ceiling still active", stExp?.inForce?.state === "link expired" && stExp?.ceiling?.state === "active", stExp);
const fresh = await mkLink(ceilPos, [caveat.totalValueCap(parseEther("1")), caveat.expiresAt((await chainNow()) + 7 * 86400)]);
check("a fresh link code restores it", importCode(codeOf([fresh])).status === "ok" && run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run").status === "simulated");

// 9. tampering with the stored link ---------------------------------------------------------------
const linkFile = join(dir, "link-positions.json");
const good = readFileSync(linkFile, "utf8");
const t = JSON.parse(good);
t.delegation.caveats = [];
writeFileSync(linkFile, JSON.stringify(t));
const tampered = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
check("an edited link file is refused", tampered.status === "error" && tampered.code === "authority_tampered", tampered);
writeFileSync(linkFile, good);

// 10. re-signing a ceiling makes the old link stale ----------------------------------------------------
const resign = run(env, "sign-eoa", "--wallet", "sign-me", "--via-account", account, "--scopes", "create", "--cap-create", "2", "--expiry-days", "365", "--no-gas", "--yes", "--revoke-previous");
check("re-signing the create ceiling revokes the one it replaces", resign.status === "ok" && resign.revokedPrevious?.length === 1 && resign.previousStillValid === 0 && resign.setupCodeScopes?.length === 2, resign);
const stale = run(env, "create-atoms", "--account", user, "--atom", label + "-2", "--dry-run");
check("the link of the replaced ceiling is not used: a new link code is asked for", stale.status === "action_required" && stale.code === "link_required", stale);
await refused("the old create link", codeOf([linkCreate]), "link_ceiling_replaced");
check("positions is untouched by it", run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run").status === "simulated");

// 11. switching back to a direct delegation: the latest signed grant is used -------------------------
const back = run(env, "sign-eoa", "--wallet", "sign-me", "--scopes", "create", "--cap-create", "1", "--expiry-days", "30", "--no-gas", "--yes");
check("a later direct delegation lists the ceiling it supersedes as still valid", back.status === "ok" && back.previousStillValid === 1 && !back.setupCode, back);
const directAtom = run(env, "create-atoms", "--account", user, "--atom", label + "-3", "--dry-run");
check("…and is the one the agent uses", directAtom.status === "simulated" && directAtom.via === undefined, directAtom);

// 12. revoke: the user's own flow covers ceilings ------------------------------------------------------
const rv = run(env, "revoke", "--wallet", "sign-me", "--scopes", "positions,create");
check("revoke disables the ceilings (and the direct delegation), sent by the wallet", rv.status === "ok" && Object.keys(rv.results ?? {}).filter((k) => k.startsWith("ceiling-")).length === 2 && Object.values(rv.results).every((v: any) => /^revoked/.test(v)), rv);
const after = run(env, "deposit", "--account", user, "--term", termId, "--assets", "0.1", "--dry-run");
check("after revoking the ceiling the chain is refused", after.status === "error" && after.code === "authority_revoked", after);
const dead = await sim(agent, [fresh, ceilPos], net.multiVault, parseEther("0.1"), okCall);
check("…on-chain too: the link dies with its ceiling", dead !== "ok", dead);
await refused("a link under a revoked ceiling", codeOf([await mkLink(ceilPos, [])]), "link_ceiling_revoked");
const noCode = run(env, "setup-code");
check("setup-code has nothing left to offer", noCode.status === "error" && noCode.code === "no_ceiling", noCode);
const stEnd = run(env, "status").accounts?.[0];
check("status: ceilings revoked, gas refill untouched", stEnd?.quest?.scopes?.positions?.ceiling?.state === "revoked" && stEnd?.quest?.scopes?.positions?.inForce?.state === "ceiling revoked" && stEnd?.delegations?.gas?.state === "active", stEnd);

ows.deleteWallet("sign-me", env.OWS_VAULT_PATH);
done();
