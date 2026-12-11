/**
 * Quest variant, offline: agent delegation account derivation, ceiling caveats, setup / link codes,
 * every structural refusal of a link, chain building, store separation.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Implementation, getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import { keccak256, parseEther, stringToHex, toFunctionSelector, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount, sign, serializeSignature } from "viem/accounts";
import { delegationDigest, delegationHash, fromJson, permissionContext, toJson, type Caveat, type Delegation } from "../src/core/delegation.js";
import { describeDelegation } from "../src/core/describe.js";
import { FRAMEWORK, NETWORKS } from "../src/core/networks.js";
import {
  LINK_PREFIX,
  QUEST_ACCOUNT_SALT,
  QuestError,
  SETUP_PREFIX,
  agentDelegationAccount,
  ceilingRedeemer,
  ceilingSelectors,
  checkCeilingRecord,
  checkLinkAgainstCeiling,
  decodeLinkCode,
  decodeSetupCode,
  encodeLinkCode,
  encodeSetupCode,
  tighter,
  toCodeDelegation,
} from "../src/core/quest.js";
import { CREATE_METHODS, POSITION_METHODS, buildCeiling, buildScope, caveat } from "../src/core/scopes.js";
import { decodePermissionContext } from "../src/core/verify.js";

const USER_KEY = ("0x" + "11".repeat(32)) as Hex;
const USER = privateKeyToAccount(USER_KEY).address;
const AGENT = "0x2222222222222222222222222222222222222222" as Address;
const OTHER = "0x3333333333333333333333333333333333333333" as Address;
const MV = NETWORKS.testnet.multiVault;
const NOW = 1_800_000_000;
const E = FRAMEWORK.enforcers;
const sel = (sig: string) => toFunctionSelector(`function ${sig}`);

const refuses = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof QuestError, `expected a QuestError, got ${e}`);
    assert.equal(e.code, code, e.message);
    return true;
  });

test("the agent delegation account is the kit's Hybrid counterfactual address for the Quest salt", async () => {
  assert.equal(QUEST_ACCOUNT_SALT, keccak256(stringToHex("quest.agent-delegation-account.v1")));
  assert.equal(QUEST_ACCOUNT_SALT, "0x851521a4161ba840c036e95004da1a51b1a71570babd55bbc4a0963d8494cdb6");
  const mine = await agentDelegationAccount(USER);
  // The Quest app's derivation: chain-1 v1.3.0 environment, Hybrid owned by the wallet, no passkey.
  const env = getSmartAccountsEnvironment(1);
  const kit = (salt: Hex, owner: Address = USER) =>
    getCounterfactualAccountData({ factory: env.SimpleFactory, implementations: env.implementations, implementation: Implementation.Hybrid, deployParams: [owner, [], [], []], deploySalt: salt });
  const theirs = await kit(QUEST_ACCOUNT_SALT);
  assert.equal(mine.address.toLowerCase(), theirs.address.toLowerCase());
  assert.equal(mine.factoryData, theirs.factoryData);
  // Same addresses on both Intuition chains.
  for (const id of [1155, 13579]) {
    const e = getSmartAccountsEnvironment(id);
    assert.equal(e.SimpleFactory.toLowerCase(), FRAMEWORK.simpleFactory.toLowerCase());
    assert.equal(e.implementations.HybridDeleGatorImpl!.toLowerCase(), FRAMEWORK.hybridDeleGatorImpl.toLowerCase());
    assert.equal((e.caveatEnforcers as Record<string, string>).RedeemerEnforcer!.toLowerCase(), E.redeemer.toLowerCase());
  }
  // Never the B2 smart account of the same wallet (empty salt), and wallet-specific.
  assert.notEqual(mine.address.toLowerCase(), (await kit("0x")).address.toLowerCase());
  assert.notEqual(mine.address, (await agentDelegationAccount(OTHER)).address);
  assert.equal((await agentDelegationAccount(USER.toLowerCase() as Address)).address, mine.address, "address case does not matter");
  // Regression pin, computed once with @metamask/smart-accounts-kit 2.0.0 as above for the wallet of key 0x11…11.
  assert.equal(mine.address, PINNED_ACCOUNT);
});
const PINNED_ACCOUNT = "0x34BF23201292E5fA3a88c32bb906c73B1B4EAE17";

test("a ceiling is the direct scope's caveats, in order, plus the redeemer last", () => {
  for (const scope of ["positions", "create"] as const) {
    const o = { account: USER, multiVault: MV, capWei: parseEther("5"), expiresAt: NOW + 365 * 86400, agent: AGENT, now: NOW };
    const direct = buildScope(scope, "b3", o);
    const ceiling = buildCeiling(scope, o);
    assert.deepEqual(ceiling.caveats.slice(0, -1), direct.caveats, `${scope}: direct caveats unchanged, same order`);
    assert.deepEqual(ceiling.summary, direct.summary);
    const last = ceiling.caveats.at(-1)!;
    assert.equal(last.enforcer, "0xE144b0b2618071B4E56f746313528a669c7E65c5");
    assert.equal(last.terms, AGENT.toLowerCase(), "terms = the agent address, packed (20 bytes)");
    assert.equal(last.args, "0x");
  }
  const pos = buildCeiling("positions", { account: USER, multiVault: MV, capWei: parseEther("5"), expiresAt: NOW + 10, agent: AGENT, now: NOW });
  assert.deepEqual(
    pos.caveats.map((c) => c.enforcer),
    [E.allowedTargets, E.allowedMethods, E.allowedCalldata, E.nativeTokenTransferAmount, E.timestamp, E.redeemer],
  );
  assert.equal(pos.caveats[0]!.terms, MV.toLowerCase());
  assert.equal(pos.caveats[1]!.terms, "0x" + POSITION_METHODS.map((m) => sel(m).slice(2)).join(""));
  assert.equal(pos.caveats[2]!.terms.toLowerCase(), "0x" + "00".repeat(31) + "04" + "00".repeat(12) + USER.slice(2).toLowerCase());
  assert.equal(pos.caveats[3]!.terms, toHex(parseEther("5"), { size: 32 }));
  assert.equal(pos.caveats[4]!.terms, "0x" + "00".repeat(16) + toHex(NOW + 10, { size: 16 }).slice(2));
  const create = buildCeiling("create", { account: USER, multiVault: MV, capWei: null, expiresAt: null, agent: AGENT, now: NOW });
  assert.deepEqual(create.caveats.map((c) => c.enforcer), [E.allowedTargets, E.allowedMethods, E.redeemer]);
  assert.equal(create.caveats[1]!.terms, "0x" + CREATE_METHODS.map((m) => sel(m).slice(2)).join(""));
});

const mkCeiling = async (scope: "positions" | "create" = "positions"): Promise<Delegation> => {
  const account = (await agentDelegationAccount(USER)).address;
  const { caveats } = buildCeiling(scope, { account: USER, multiVault: MV, capWei: parseEther("5"), expiresAt: NOW + 365 * 86400, agent: AGENT, now: NOW });
  return { delegate: account, delegator: USER, authority: FRAMEWORK.rootAuthority, caveats, salt: 2n ** 200n + 5n, signature: ("0x" + "ab".repeat(65)) as Hex };
};

test("the pre-signing check requires the redeemer in ceiling mode and refuses anything else", async () => {
  const via = (await agentDelegationAccount(USER)).address;
  const ctx = { account: USER, agent: AGENT, multiVault: MV, via };
  const d = await mkCeiling();
  const ok = describeDelegation(d, ctx);
  assert.deepEqual(ok.problems, []);
  assert.ok(ok.lines.some((l) => l.includes(`goes to your agent delegation account ${via}`)));
  assert.ok(ok.lines.some((l) => /Only the agent's key/.test(l) && l.includes(AGENT)));
  assert.ok(ok.lines.some((l) => /set from your Quest profile/.test(l)));
  assert.ok(ok.lines.some((l) => /only go to YOUR wallet/.test(l)), "the direct scope's guarantees are still described");
  const without = { ...d, caveats: d.caveats.slice(0, -1) };
  assert.match(describeDelegation(without, ctx).problems.join(), /does NOT restrict who can use it/);
  const swap = (c: Caveat) => ({ ...d, caveats: [...d.caveats.slice(0, -1), c] });
  assert.match(describeDelegation(swap(caveat.redeemer([OTHER])), ctx).problems.join(), /not only by the agent/);
  assert.match(describeDelegation(swap(caveat.redeemer([AGENT, OTHER])), ctx).problems.join(), /not only by the agent/);
  assert.match(describeDelegation({ ...d, caveats: [...d.caveats, caveat.redeemer([AGENT])] }, ctx).problems.join(), /appears twice/);
  assert.match(describeDelegation({ ...d, delegate: AGENT }, ctx).problems.join(), /not to your agent delegation account/);
  assert.match(describeDelegation({ ...d, delegate: OTHER }, ctx).problems.join(), /not to your agent delegation account/);
  assert.match(describeDelegation({ ...d, caveats: d.caveats.filter((c) => c.enforcer !== E.allowedCalldata) }, ctx).problems.join(), /NOT locked to your wallet/, "existing checks still apply");
  // Direct mode is unchanged: a ceiling is not acceptable there, nor is a redeemer caveat.
  const direct = describeDelegation(d, { account: USER, agent: AGENT, multiVault: MV }).problems.join();
  assert.match(direct, /not to the agent/);
  assert.match(direct, /unknown restriction/);
});

test("setup code: one line, fixed prefix, base64url JSON, round trip with 32-byte hex salts", async () => {
  const account = (await agentDelegationAccount(USER)).address;
  const ceilings = [await mkCeiling("positions"), await mkCeiling("create")];
  const code = encodeSetupCode({ chainId: 13579, wallet: USER, agent: AGENT, account, ceilings: ceilings.map(toCodeDelegation) });
  assert.match(code, /^quest-agent-setup\.v1\.[A-Za-z0-9_-]+$/, "one line, no padding");
  const json = JSON.parse(Buffer.from(code.slice(SETUP_PREFIX.length + 1), "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(json), ["v", "chainId", "wallet", "agent", "account", "ceilings"]);
  assert.equal(json.v, 1);
  assert.deepEqual(Object.keys(json.ceilings[0]), ["delegate", "delegator", "authority", "caveats", "salt", "signature"]);
  assert.deepEqual(Object.keys(json.ceilings[0].caveats[0]), ["enforcer", "terms", "args"]);
  assert.equal(json.ceilings[0].salt, toHex(2n ** 200n + 5n, { size: 32 }));
  assert.equal(json.ceilings[0].salt.length, 66);
  const back = decodeSetupCode(code);
  assert.deepEqual({ chainId: back.chainId, wallet: back.wallet, agent: back.agent, account: back.account }, { chainId: 13579, wallet: USER, agent: AGENT, account });
  assert.deepEqual(back.delegations.map(delegationHash), ceilings.map(delegationHash), "struct hashes survive the round trip");
  assert.equal(back.delegations[0]!.salt, ceilings[0]!.salt);
  assert.equal(back.delegations[0]!.signature, ceilings[0]!.signature);
  refuses(() => decodeLinkCode(code), "wrong_code_type");
});

const mkLink = async (ceiling: Delegation, caveats: Caveat[], over: Partial<Delegation> = {}): Promise<Delegation> => {
  const d: Delegation = { delegate: AGENT, delegator: ceiling.delegate, authority: delegationHash(ceiling), caveats, salt: 99n, signature: "0x", ...over };
  // What the Quest app does: the wallet's 65-byte ECDSA over the DelegationManager EIP-712 digest.
  d.signature = serializeSignature(await sign({ hash: delegationDigest(d, 13579), privateKey: USER_KEY }));
  return d;
};
const linkCode = (links: Delegation[], over: Record<string, unknown> = {}) =>
  encodeLinkCode({ chainId: 13579, wallet: USER, agent: AGENT, account: links[0]!.delegator, links: links.map(toCodeDelegation), ...over } as any);
const raw = (prefix: string, body: unknown) => `${prefix}.${Buffer.from(JSON.stringify(body)).toString("base64url")}`;

test("link code decoding: shape, version and type refusals", async () => {
  const ceiling = await mkCeiling();
  const link = await mkLink(ceiling, [caveat.totalValueCap(parseEther("1")), caveat.expiresAt(NOW + 86400)]);
  const code = linkCode([link]);
  assert.match(code, /^quest-agent-link\.v1\.[A-Za-z0-9_-]+$/);
  const c = decodeLinkCode(`  ${code}\n`);
  assert.equal(c.chainId, 13579);
  assert.equal(c.wallet, USER);
  assert.equal(c.agent, AGENT);
  assert.equal(c.account, ceiling.delegate);
  assert.equal(delegationHash(c.delegations[0]!), delegationHash(link));
  assert.equal(c.delegations[0]!.salt, 99n);

  const body = JSON.parse(Buffer.from(code.slice(LINK_PREFIX.length + 1), "base64url").toString("utf8"));
  refuses(() => decodeLinkCode("hello"), "bad_link_code");
  refuses(() => decodeLinkCode(""), "bad_link_code");
  refuses(() => decodeLinkCode(`${LINK_PREFIX}.`), "bad_link_code");
  refuses(() => decodeLinkCode(`${LINK_PREFIX}.not base64!`), "bad_link_code");
  refuses(() => decodeLinkCode(`${LINK_PREFIX}.${Buffer.from("not json").toString("base64url")}`), "bad_link_code");
  refuses(() => decodeLinkCode(code.slice(0, -40)), "bad_link_code");
  refuses(() => decodeLinkCode(`${LINK_PREFIX}.${"A".repeat(70_000)}`), "bad_link_code");
  refuses(() => decodeLinkCode(raw("quest-agent-link.v2", body)), "unsupported_version");
  refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, v: 2 })), "unsupported_version");
  refuses(() => decodeLinkCode(raw(SETUP_PREFIX, body)), "wrong_code_type");
  refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, chainId: "13579" })), "bad_link_code");
  refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, wallet: "0x12" })), "bad_link_code");
  refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, links: [] })), "bad_link_code");
  refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, links: undefined })), "bad_link_code");
  const one = body.links[0];
  for (const broken of [
    { ...one, salt: "99" },
    { ...one, salt: "0x63" },
    { ...one, authority: "0x1234" },
    { ...one, delegate: "agent" },
    { ...one, signature: "sig" },
    { ...one, caveats: "none" },
    { ...one, caveats: [{ enforcer: E.timestamp, terms: "0x00" }] },
    { ...one, caveats: [{ enforcer: "0x1", terms: "0x", args: "0x" }] },
    null,
  ])
    refuses(() => decodeLinkCode(raw(LINK_PREFIX, { ...body, links: [broken] })), "bad_link_code");
});

test("a working link may only tighten its ceiling", async () => {
  const ceiling = await mkCeiling("positions");
  const ctx = { account: ceiling.delegate, agent: AGENT };
  const methods = (sigs: string[]) => caveat.allowedMethods(sigs);

  const full = await mkLink(ceiling, [methods(POSITION_METHODS.slice(0, 2)), caveat.totalValueCap(parseEther("1")), caveat.expiresAt(NOW + 86400)]);
  assert.deepEqual(checkLinkAgainstCeiling(full, ceiling, ctx), {
    methods: POSITION_METHODS.slice(0, 2).map(sel),
    capWei: parseEther("1").toString(),
    expiresAt: NOW + 86400,
    notBefore: null,
  });
  assert.deepEqual(checkLinkAgainstCeiling(await mkLink(ceiling, []), ceiling, ctx), { methods: null, capWei: null, expiresAt: null, notBefore: null }, "no caveat: the ceiling alone applies");
  assert.deepEqual(ceilingSelectors(ceiling), POSITION_METHODS.map(sel));
  assert.equal(ceilingRedeemer(ceiling), AGENT);
  assert.equal(ceilingRedeemer({ ...ceiling, caveats: ceiling.caveats.slice(0, -1) }), null);
  assert.equal(ceilingRedeemer({ ...ceiling, caveats: [...ceiling.caveats.slice(0, -1), caveat.redeemer([AGENT, OTHER])] }), null);

  const bad = async (code: string, caveats: Caveat[], over: Partial<Delegation> = {}, c: Delegation = ceiling) => {
    const link = await mkLink(c, caveats, over);
    refuses(() => checkLinkAgainstCeiling(link, ceiling, ctx), code);
  };
  await bad("link_wrong_delegator", [], { delegator: USER });
  await bad("link_wrong_delegator", [], { delegator: OTHER });
  await bad("link_wrong_delegate", [], { delegate: OTHER });
  await bad("link_unknown_ceiling", [], { authority: FRAMEWORK.rootAuthority });
  await bad("link_unknown_ceiling", [], {}, await mkCeiling("create"));
  await bad("link_widens_methods", [methods(CREATE_METHODS)]);
  await bad("link_widens_methods", [methods([...POSITION_METHODS, "approve(address,uint8)"])]);
  await bad("link_bad_caveat", [caveat.totalValueCap(1n), caveat.totalValueCap(2n)]);
  await bad("link_bad_caveat", [caveat.expiresAt(NOW + 1), caveat.expiresAt(NOW + 2)]);
  await bad("link_bad_caveat", [methods(POSITION_METHODS), methods(POSITION_METHODS)]);
  for (const forbidden of [caveat.allowedTargets([OTHER]), caveat.pinFirstArg(OTHER), caveat.redeemer([OTHER]), caveat.exactCalldata("0x"), caveat.periodicNative(1n, 1, NOW), { enforcer: E.valueLte, terms: toHex(1n, { size: 32 }), args: "0x" as Hex }, { enforcer: OTHER, terms: "0x" as Hex, args: "0x" as Hex }])
    await bad("link_bad_caveat", [forbidden]);
  await bad("link_bad_caveat", [{ enforcer: E.allowedMethods, terms: "0x", args: "0x" }]);
  await bad("link_bad_caveat", [{ enforcer: E.allowedMethods, terms: "0x112233", args: "0x" }]);
  await bad("link_bad_caveat", [{ enforcer: E.nativeTokenTransferAmount, terms: "0x01", args: "0x" }]);
  await bad("link_bad_caveat", [{ enforcer: E.timestamp, terms: "0x01", args: "0x" }]);
  await bad("link_bad_caveat", [{ ...caveat.totalValueCap(1n), args: "0x01" }]);
  // The ceiling must be the one granted to this agent delegation account.
  refuses(() => checkLinkAgainstCeiling(full, { ...ceiling, delegate: OTHER }, ctx), "link_unknown_ceiling");
});

test("the redeemed chain is [working link, ceiling], leaf first", async () => {
  const ceiling = await mkCeiling();
  const link = await mkLink(ceiling, [caveat.totalValueCap(parseEther("1"))]);
  const decoded = decodePermissionContext(permissionContext([link, ceiling]));
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0]!.delegate, AGENT, "leaf: granted to the agent");
  assert.equal(decoded[0]!.delegator, ceiling.delegate, "leaf: signed for the agent delegation account");
  assert.equal(decoded[0]!.authority, delegationHash(ceiling), "leaf hangs from the ceiling");
  assert.equal(decoded[1]!.delegator, USER, "root: the user's wallet — the call executes as it");
  assert.equal(decoded[1]!.delegate, decoded[0]!.delegator);
  assert.equal(decoded[1]!.authority, FRAMEWORK.rootAuthority);
  assert.equal(delegationHash(decoded[0]!), delegationHash(link));
  assert.equal(delegationHash(decoded[1]!), delegationHash(ceiling));
});

test("stored ceilings are re-checked from their signed struct", async () => {
  const d = await mkCeiling();
  const rec = (x: Delegation = d, over: Record<string, unknown> = {}) =>
    ({
      version: 1, kind: "ceiling", path: "b3", scope: "positions", chainId: 13579, account: USER, delegator: USER, delegate: x.delegate, agent: AGENT,
      delegationManager: FRAMEWORK.delegationManager, delegationHash: delegationHash(x), permissionContext: permissionContext([x]),
      summary: { scope: "positions", target: MV, methods: POSITION_METHODS, pinned: null, capWei: null, expiresAt: null }, delegation: toJson(x), createdAt: "2026-01-01T00:00:00.000Z", ...over,
    }) as any;
  const net = NETWORKS.testnet;
  assert.equal(await checkCeilingRecord(rec(), net, AGENT), null);
  assert.equal((await checkCeilingRecord(rec(), NETWORKS.mainnet, AGENT))?.code, "wrong_chain");
  assert.equal((await checkCeilingRecord(rec(d, { delegationManager: OTHER }), net, AGENT))?.code, "wrong_manager");
  assert.equal((await checkCeilingRecord(rec(d, { delegationHash: "0x" + "00".repeat(32) }), net, AGENT))?.code, "tampered");
  assert.equal((await checkCeilingRecord(rec(d, { delegation: toJson({ ...d, salt: 1n }) }), net, AGENT))?.code, "tampered", "edited struct");
  assert.equal((await checkCeilingRecord(rec({ ...d, delegate: OTHER }), net, AGENT))?.code, "tampered", "not the wallet's agent delegation account");
  assert.equal((await checkCeilingRecord(rec({ ...d, authority: delegationHash(d) }), net, AGENT))?.code, "tampered", "not root");
  assert.equal((await checkCeilingRecord(rec({ ...d, caveats: d.caveats.slice(0, -1) }), net, AGENT))?.code, "tampered", "no redeemer");
  assert.equal((await checkCeilingRecord(rec(), net, OTHER))?.code, "wrong_delegate", "agent wallet changed");
  assert.equal(delegationHash(fromJson(rec().delegation)), delegationHash(d));
});

test("the store keeps ceilings and links apart from direct delegations; the latest signed grant is used", async () => {
  process.env.INTUITION_HOME = mkdtempSync(join(tmpdir(), "intuition-quest-unit-"));
  const store = await import("../src/core/store.js");
  const d = await mkCeiling();
  const base = { version: 1 as const, chainId: 13579, account: USER, delegationManager: FRAMEWORK.delegationManager };
  const summary = { scope: "positions" as const, target: MV, methods: POSITION_METHODS, pinned: null, capWei: null, expiresAt: null };
  const direct = { ...base, kind: "delegation" as const, path: "b3" as const, scope: "positions" as const, delegator: USER, delegate: AGENT, delegationHash: ("0x" + "01".repeat(32)) as Hex, permissionContext: "0x" as Hex, summary, delegation: toJson({ ...d, delegate: AGENT }), createdAt: "2026-01-01T00:00:00.000Z" };
  const ceiling = { ...base, kind: "ceiling" as const, path: "b3" as const, scope: "positions" as const, delegator: USER, delegate: d.delegate, agent: AGENT, delegationHash: delegationHash(d), permissionContext: permissionContext([d]), summary, delegation: toJson(d), createdAt: "2026-02-01T00:00:00.000Z" };
  const link = await mkLink(d, []);
  const linkRec = { ...base, kind: "link" as const, scope: "positions" as const, delegator: d.delegate, delegate: AGENT, delegationHash: delegationHash(link), ceilingHash: delegationHash(d), summary: { methods: null, capWei: null, expiresAt: null, notBefore: null }, delegation: toJson(link), createdAt: "2026-02-02T00:00:00.000Z" };

  store.saveDelegation(direct);
  assert.equal(store.currentGrant(13579, USER, "positions")?.mode, "direct");
  assert.match(store.saveCeiling(ceiling), /ceiling-positions\.json$/);
  const noLink = store.currentGrant(13579, USER, "positions");
  assert.ok(noLink?.mode === "quest" && noLink.link === null, "ceiling signed last, no link yet");
  assert.match(store.saveLink(linkRec), /link-positions\.json$/);
  const withLink = store.currentGrant(13579, USER, "positions");
  assert.ok(withLink?.mode === "quest" && withLink.link?.delegationHash === linkRec.delegationHash);

  assert.deepEqual(store.loadHistory(13579, USER).map((r) => r.kind), ["delegation"], "direct history never lists ceilings or links");
  assert.deepEqual(store.loadHistory(13579, USER, "positions").map((r) => r.delegationHash), [direct.delegationHash]);
  assert.deepEqual(store.loadCeilingHistory(13579, USER).map((r) => r.delegationHash), [ceiling.delegationHash]);
  assert.deepEqual(store.loadLinkHistory(13579, USER).map((r) => r.delegationHash), [linkRec.delegationHash]);
  assert.equal(store.loadDelegation(13579, USER, "positions")?.delegationHash, direct.delegationHash, "the direct file is untouched");
  assert.equal(store.currentGrant(13579, USER, "create"), null);
  assert.equal(store.currentGrant(13579, USER, "gas"), null);

  // A new ceiling makes the stored link stale; a later direct delegation takes over again.
  const d2 = { ...d, salt: 7n };
  store.saveCeiling({ ...ceiling, delegationHash: delegationHash(d2), delegation: toJson(d2), createdAt: "2026-03-01T00:00:00.000Z" });
  const stale = store.currentGrant(13579, USER, "positions");
  assert.ok(stale?.mode === "quest" && stale.link === null);
  assert.equal(store.loadCeilingHistory(13579, USER).length, 2, "the replaced ceiling stays on record, revocable");
  store.saveDelegation({ ...direct, delegationHash: ("0x" + "02".repeat(32)) as Hex, createdAt: "2026-04-01T00:00:00.000Z" });
  assert.equal(store.currentGrant(13579, USER, "positions")?.mode, "direct");
  delete process.env.INTUITION_HOME;
});

test("the limit in force is the tighter of the two", () => {
  assert.equal(tighter(5n, 2n), 2n);
  assert.equal(tighter(null, 2n), 2n);
  assert.equal(tighter(5n, null), 5n);
  assert.equal(tighter<bigint>(null, null), null);
  assert.equal(tighter(10, 20), 10);
});
