/**
 * Quest variant end-to-end: ceilings signed with `sign-eoa --via-account`, setup code, the agent
 * delegation account deployed by the agent at signing (and retried by `await-link` when that failed), a
 * link code produced the way the Quest app does (wallet ECDSA over the DelegationManager digest),
 * `import-link` and its refusals, the browser handoff (`await-link`: detached listener, `--check`, a new
 * call replacing the previous one, POST from the "browser", timeout), agent actions through the chain
 * [working link, ceiling], on-chain redeemer check, link cap / expiry, revocation of the ceiling.
 * Fork only (needs time travel and a locally known user key):
 *
 *   anvil --fork-url https://rpc.intuition.systems/http --chain-id 1155 --hardfork prague
 *   node --import tsx test/e2e-quest.ts
 */
import * as ows from "@open-wallet-standard/core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, parseEther, type Address, type Hex } from "viem";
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

// The factory is emptied for this run, so that the agent's deployment of the account fails: signing must still succeed.
const setCode = (addr: Address, code: Hex) => f.client.request({ method: "anvil_setCode" as any, params: [addr, code] as any });
const codeAt = async (addr: Address) => (await f.client.getCode({ address: addr })) ?? "0x";
const factoryCode = await codeAt(FRAMEWORK.simpleFactory);
await setCode(FRAMEWORK.simpleFactory, "0x");
const signed = run(env, "sign-eoa", "--wallet", "sign-me", "--via-account", account, "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "365", "--gas-amount", "0.5", "--gas-days", "7", "--yes");
await setCode(FRAMEWORK.simpleFactory, factoryCode);
check("sign-eoa --via-account upgrades the wallet and signs 2 ceilings + the direct gas refill", signed.status === "ok" && signed.upgrade?.upgraded === true && signed.delegations?.positions?.ceiling === true && signed.delegations?.create?.ceiling === true && signed.delegations?.gas && !signed.delegations.gas.ceiling, signed);
check("a failed deployment of the agent delegation account is reported, and does not fail the signing", signed.agentDelegationAccount?.address === account && signed.agentDelegationAccount.deployed === false && signed.agentDelegationAccount.deployTx === undefined && signed.accountDeploy?.status === "failed" && typeof signed.accountDeploy.reason === "string" && (await codeAt(account)) === "0x", signed);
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

// 3. what the Quest app does: sign the links with the wallet (the account is created by the agent) ------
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

// 3b. await-link: retries the deployment (the agent pays), starts the detached listener, returns at once ----
const QUEST = "http://localhost:8080/app/profile";
const awaitLink = (...a: string[]) => run(env, "await-link", "--no-open", "--quest-url", QUEST, ...a);
const checkLink = () => run(env, "await-link", "--check");
const reachable = (url: string) => fetch(url, { method: "OPTIONS", signal: AbortSignal.timeout(1500) }).then((r) => r.status === 204, () => false);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
check("await-link refuses a Quest address that is not https (or http on localhost)", run(env, "await-link", "--no-open", "--quest-url", "http://quest.example/app/profile").code === "bad_argument" && run(env, "await-link", "--no-open", "--quest-url", "javascript:alert(1)").code === "bad_argument");
check("await-link --check before any handoff: nothing on record", (() => { const r = checkLink(); return r.status === "ok" && r.handoff === null && r.listening === false; })());
const agentBalanceBefore = await f.client.getBalance({ address: agent });
const userNonceBefore = await f.client.getTransactionCount({ address: user });
const t0 = Date.now();
const h1 = awaitLink();
check("await-link returns at once with one JSON object", h1.status === "ok" && Date.now() - t0 < 30_000 && typeof h1.stateFile === "string" && existsSync(h1.stateFile) && h1.opened === false && Date.parse(h1.expiresAt) > Date.now() + 25 * 60_000, h1);
check("await-link created the agent delegation account, sent by the agent", h1.agentDelegationAccount?.address === account && h1.agentDelegationAccount.deployed === true && /^0x[0-9a-f]{64}$/.test(h1.agentDelegationAccount.deployTx ?? "") && h1.accountDeploy === undefined && (await f.client.getBalance({ address: agent })) < agentBalanceBefore && (await f.client.getTransactionCount({ address: user })) === userNonceBefore, h1);
const deployRc = await f.client.getTransactionReceipt({ hash: h1.agentDelegationAccount.deployTx });
check("…with the factory call agentDelegationAccount() computes", deployRc.from.toLowerCase() === agent.toLowerCase() && deployRc.to?.toLowerCase() === FRAMEWORK.simpleFactory.toLowerCase() && (await f.client.getTransaction({ hash: h1.agentDelegationAccount.deployTx })).input === factoryData, deployRc);
const owner = await f.client.readContract({ address: account, abi: hybridAbi, functionName: "owner" });
check("the account deploys at the derived address, owned by the (7702-upgraded) wallet, no passkey", owner === user && (await f.client.readContract({ address: account, abi: hybridAbi, functionName: "getKeyIdHashesCount" })) === 0n, owner);
check("the browser address is <quest url>#agent-setup=<setup code>&return=<encoded listener address>", h1.url === `${QUEST}#agent-setup=${signed.setupCode}&return=${encodeURIComponent(h1.returnUrl)}` && /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/.test(h1.returnUrl), h1);
const state1 = JSON.parse(readFileSync(h1.stateFile, "utf8"));
check("the state file is in the wallet's folder and names the listener", h1.stateFile === join(dir, "quest-handoff.json") && state1.state === "waiting" && Number.isInteger(state1.pid) && h1.returnUrl === `http://127.0.0.1:${state1.port}/${state1.id}` && state1.expiresAt === h1.expiresAt, state1);
check("the listener runs detached, after the command has returned", await reachable(h1.returnUrl));
const c1 = checkLink();
check("await-link --check prints the state: waiting, listening", c1.status === "ok" && c1.handoff?.state === "waiting" && c1.handoff.pid === state1.pid && c1.listening === true && typeof c1.next === "string", c1);
const stWaiting = run(env, "status").accounts?.[0]?.quest;
check("status mentions the waiting handoff", stWaiting?.handoff?.state === "waiting" && stWaiting.handoff.listening === true && stWaiting.accountState === "deployed, owned by the wallet", stWaiting);
const h2 = awaitLink();
check("a new await-link stops the previous listener and starts its own", h2.status === "ok" && h2.returnUrl !== h1.returnUrl && !(await reachable(h1.returnUrl)) && (await reachable(h2.returnUrl)) && h2.agentDelegationAccount?.deployed === true && h2.agentDelegationAccount.deployTx === undefined, h2);
const postCode = async (url: string, code: string): Promise<Record<string, any>> => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "text/plain", origin: "http://localhost:8080" }, body: code });
  return { http: r.status, origin: r.headers.get("access-control-allow-origin"), ...((await r.json()) as Record<string, any>) };
};
const sentSetup = await postCode(h2.returnUrl, signed.setupCode);
check("the listener refuses a wrong code with import-link's error code and keeps waiting", sentSetup.http === 422 && sentSetup.code === "wrong_code_type" && sentSetup.origin === "http://localhost:8080" && (await reachable(h2.returnUrl)), sentSetup);
const sentForged = await postCode(h2.returnUrl, codeOf([await mkLink(ceilCreate, [], {}, generatePrivateKey())]));
const c2 = checkLink();
check("…and a link not signed by the wallet (checked on-chain); --check shows the last refusal", sentForged.http === 422 && sentForged.code === "link_bad_signature" && c2.handoff?.state === "waiting" && c2.handoff.lastError?.code === "link_bad_signature" && !existsSync(join(dir, "link-create.json")), { sentForged, c2 });
const sentGood = await postCode(h2.returnUrl, codeOf([linkCreate]));
check("the Quest profile's POST of a good link code is accepted", sentGood.http === 200 && sentGood.status === "ok" && JSON.stringify(sentGood.scopes) === '["create"]', sentGood);
await wait(500);
const c3 = checkLink();
check("…the link is stored, the state is imported, the listener is gone", existsSync(join(dir, "link-create.json")) && !existsSync(join(dir, "link-positions.json")) && c3.handoff?.state === "imported" && JSON.stringify(c3.handoff.scopes) === '["create"]' && c3.listening === false && !(await reachable(h2.returnUrl)), c3);
check("status no longer mentions a handoff", run(env, "status").accounts?.[0]?.quest?.handoff === undefined);
const h3 = awaitLink("--timeout-min", "0.03");
await wait(3500);
const c4 = checkLink();
check("a handoff nobody answers expires", h3.status === "ok" && c4.handoff?.state === "expired" && c4.listening === false && !(await reachable(h3.returnUrl)), c4);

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
check("…and stores nothing from a refused code", !existsSync(join(dir, "link-positions.json")) && JSON.parse(readFileSync(join(dir, "link-create.json"), "utf8")).delegationHash === delegationHash(linkCreate));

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
check("…and finds the agent delegation account already created", resign.agentDelegationAccount?.address === account && resign.agentDelegationAccount.deployed === true && resign.agentDelegationAccount.deployTx === undefined && resign.accountDeploy === undefined, resign);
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
const noHandoff = awaitLink();
check("…and await-link stops with the same error, without starting a listener", noHandoff.status === "error" && noHandoff.code === "no_ceiling" && checkLink().handoff?.state === "expired", noHandoff);
const stEnd = run(env, "status").accounts?.[0];
check("status: ceilings revoked, gas refill untouched", stEnd?.quest?.scopes?.positions?.ceiling?.state === "revoked" && stEnd?.quest?.scopes?.positions?.inForce?.state === "ceiling revoked" && stEnd?.delegations?.gas?.state === "active", stEnd);

ows.deleteWallet("sign-me", env.OWS_VAULT_PATH);

// 13. a first setup where nothing goes wrong: the agent creates the account right after the signing ---
const pk2 = generatePrivateKey();
const user2 = privateKeyToAccount(pk2).address;
ows.importWalletPrivateKey("sign-me-2", pk2.slice(2), undefined, env.OWS_VAULT_PATH);
await f.fund(user2, "5");
const account2 = (await agentDelegationAccount(user2)).address;
const signed2 = run(env, "sign-eoa", "--wallet", "sign-me-2", "--via-account", account2, "--cap-positions", "5", "--cap-create", "1", "--expiry-days", "365", "--no-gas", "--yes");
ows.deleteWallet("sign-me-2", env.OWS_VAULT_PATH);
const rc2 = signed2.agentDelegationAccount?.deployTx ? await f.client.getTransactionReceipt({ hash: signed2.agentDelegationAccount.deployTx }) : null;
check("sign-eoa --via-account creates the agent delegation account after signing, from the agent's wallet", signed2.status === "ok" && signed2.agentDelegationAccount?.address === account2 && signed2.agentDelegationAccount.deployed === true && signed2.accountDeploy === undefined && rc2?.status === "success" && rc2.from.toLowerCase() === agent.toLowerCase() && (await f.client.getTransactionCount({ address: user2 })) === 1, signed2);
check("…a Hybrid account owned by the just-upgraded wallet alone", (await f.client.readContract({ address: account2, abi: hybridAbi, functionName: "owner" })) === user2 && (await f.client.readContract({ address: account2, abi: hybridAbi, functionName: "getKeyIdHashesCount" })) === 0n && (await codeAt(user2)).startsWith("0xef0100"));
const h5 = run(env, "await-link", "--no-open", "--account", user2, "--timeout-min", "0.02");
check("await-link for that wallet has nothing left to create", h5.status === "ok" && h5.wallet === user2 && h5.questUrl === "https://quest.dao.intuition.box/app/profile" && h5.url.startsWith(`https://quest.dao.intuition.box/app/profile#agent-setup=${signed2.setupCode}&return=`) && h5.agentDelegationAccount?.deployed === true && h5.agentDelegationAccount.deployTx === undefined, h5);
const which = run(env, "await-link", "--no-open");
check("with two wallets set up, await-link asks which one", which.status === "error" && which.code === "missing_argument" && which.accounts?.length === 2, which);
done();
