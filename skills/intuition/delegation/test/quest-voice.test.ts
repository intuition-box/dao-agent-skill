/**
 * Quest vote delegation, offline: the skill's ports held to the Quest app's own functions.
 *
 * `quest-voice-vectors.json` was produced by running the app's code on fixed inputs
 * (`quest-voice-vectors.gen.mjs`, bun, read-only): accounts, hashes, relays, the published payload, the
 * relay plan, call data and the user operation hash must come out identical here. Then what only the skill
 * has: the gate on the delegation account's calls, the signer state, the memory of what the member answered.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { delegationDigest, delegationHash, type Delegation } from "../src/core/delegation.js";
import { FRAMEWORK, NETWORKS } from "../src/core/networks.js";
import { PUBLISH_PATH, WALLET_COOKIE, askPublisher, assertAllowedAccountCall, disableRelayCallData, handleOpsCall, readSignerState, signRelay, signerBlock, userOpDigest, userOpHash, userOpTypedDataJson, type PackedUserOp } from "../src/core/quest-signer.js";
import { delegatesKey, needsAnswer, rememberAnswer, rememberSeen } from "../src/core/quest-state.js";
import {
  MANAGER_VERSIONS,
  buildRelay,
  capOf,
  chainCap,
  checkManagerChainShape,
  currentShares,
  decodeManagerPublication,
  delegateLinkOf,
  delegationTerms,
  deriveDelegationAccount,
  deriveVotingAccount,
  encodeManagerPublication,
  expiryOf,
  planRelayChanges,
  questConfig,
  sharesOfCaps,
} from "../src/core/quest-voice.js";
import { QuestError } from "../src/core/quest.js";
import type { VoicesMemory } from "../src/core/store.js";

const V = JSON.parse(readFileSync(new URL("./quest-voice-vectors.json", import.meta.url), "utf8"));
const net = NETWORKS.testnet;
const config = questConfig(net);
const { A, B, C, D } = V.wallets as Record<string, Address>;
const d = (j: any): Delegation => ({ delegate: j.delegate, delegator: j.delegator, authority: j.authority, caveats: j.caveats, salt: BigInt(j.salt), signature: j.signature });
/** bigint → decimal string, the way the vectors were written. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
const managerOf = (k: string): Address => V.accounts[k].managers[0];
const AB = d(V.delegations.AB);
const linkA = d(V.managerLinks.A);
const relC = d(V.relays.C);

test("the deployment the vectors were made for is the skill's", () => {
  assert.equal(V.chainId, net.chainId);
  assert.equal(V.config.enforcer, config.enforcer);
  assert.equal(V.config.collectionId, config.collectionId);
  assert.equal(V.config.multivault, config.multivault);
  assert.equal(V.MANAGER_VERSIONS, MANAGER_VERSIONS);
});

test("voting accounts and delegation accounts v1..5 derive as in the app", async () => {
  for (const [k, w] of Object.entries(V.wallets as Record<string, Address>)) {
    assert.equal(await deriveVotingAccount(w), V.accounts[k].votingAccount, `voting account of ${k}`);
    for (let v = 1; v <= MANAGER_VERSIONS; v++) assert.equal((await deriveDelegationAccount(w, v)).address, V.accounts[k].managers[v - 1], `delegation account v${v} of ${k}`);
  }
});

test("delegation hashes, terms, expiry and manager links read as in the app", async () => {
  for (const k of ["A", "B", "C"]) assert.equal(delegationHash(d(V.managerLinks[k])), V.managerLinkHashes[k]);
  for (const k of ["AB", "BC", "BD"]) assert.equal(delegationHash(d(V.delegations[k])), V.delegationHashes[k]);
  assert.deepEqual(plain(delegationTerms(AB, config)), V.terms.AB);
  assert.deepEqual(plain(delegationTerms(d(V.delegations.BC), config)), V.terms.BC);
  assert.equal(delegationTerms(linkA, config), V.terms.linkA); // a manager link carries no delegation terms
  assert.equal(expiryOf(AB)?.toString(), V.expiry.AB);
  assert.equal(expiryOf(d(V.delegations.BC)), V.expiry.BC);
  assert.deepEqual(await delegateLinkOf(config, B, d(V.managerLinks.B)), V.delegateLinks.B);
  assert.deepEqual(await delegateLinkOf(config, C, d(V.managerLinks.C)), V.delegateLinks.C);
  assert.equal((await delegateLinkOf(config, C, d(V.managerLinks.B))).ok, false);
});

test("buildRelay builds the app's relay, bit for bit", () => {
  const base = { config, parent: AB, carrierManager: managerOf("B") };
  const c = buildRelay({ ...base, nextManager: managerOf("C"), delegateLink: V.delegateLinks.C.delegateLink, domainId: config.collectionId, capPerQuest: 3n * 10n ** 17n, salt: BigInt(V.relays.C.salt) });
  assert.deepEqual(plain(c), plain(relC));
  assert.equal(delegationHash(c), V.relayHashes.C);
  assert.equal(delegationDigest(c, net.chainId), V.relayDigests.C);

  const toD = buildRelay({ ...base, nextManager: managerOf("D"), delegateLink: null, capPerQuest: 10n ** 17n, expiresAt: 1_900_000_000n, salt: BigInt(V.relays.D.salt) });
  assert.deepEqual(plain(toD), plain(d(V.relays.D)));
  assert.equal(delegationHash(toD), V.relayHashes.D);
  assert.equal(delegationDigest(toD, net.chainId), V.relayDigests.D);

  const dflt = buildRelay({ ...base, nextManager: managerOf("C"), delegateLink: V.delegateLinks.C.delegateLink, salt: BigInt(V.relays.default.salt) });
  assert.equal(delegationHash(dflt), V.relayHashes.default);

  // without a salt each relay is new: a disabled hash is never signed again
  assert.notEqual(delegationHash(buildRelay({ ...base, nextManager: managerOf("C"), delegateLink: null })), delegationHash(buildRelay({ ...base, nextManager: managerOf("C"), delegateLink: null })));
});

test("buildRelay refuses what the app refuses, in the app's words", () => {
  const base = { config, parent: AB, carrierManager: managerOf("B"), nextManager: managerOf("C"), delegateLink: null };
  const says = (key: string, fn: () => unknown) => assert.throws(fn, (e: any) => e.message === V.relayErrors[key], key);
  says("notCarrier", () => buildRelay({ ...base, carrierManager: managerOf("C") }));
  says("backToOwnerWallet", () => buildRelay({ ...base, nextManager: A }));
  says("backToCarrier", () => buildRelay({ ...base, nextManager: managerOf("B") }));
  says("capAbove", () => buildRelay({ ...base, capPerQuest: 5n * 10n ** 17n }));
  says("capZero", () => buildRelay({ ...base, capPerQuest: 0n }));
  says("managerLinkAsParent", () => buildRelay({ ...base, parent: d(V.managerLinks.B) }));
  says("zeroDelegate", () => buildRelay({ ...base, nextManager: "0x0000000000000000000000000000000000000000" }));
  says("anyDelegate", () => buildRelay({ ...base, nextManager: "0x0000000000000000000000000000000000000a11" }));
});

test("a relay is published as the app publishes it, and read back", () => {
  const signed = { ...d(V.publication.input.delegation), hash: V.relayHashes.C as Hex };
  assert.deepEqual(encodeManagerPublication({ chainId: net.chainId, kind: "relay", from: B, to: C, delegation: signed }), V.publication.thing);
  assert.deepEqual(encodeManagerPublication({ chainId: net.chainId, kind: "delegation", from: A, to: B, delegation: AB }), V.publicationDelegation.thing);
  assert.deepEqual(encodeManagerPublication({ chainId: net.chainId, kind: "manager-link", from: A, to: A, delegation: linkA }), V.publicationLink.thing);
  const back = decodeManagerPublication(V.publication.thing.description)!;
  assert.equal(back.kind, "relay");
  assert.equal(back.from, V.publicationDecoded.from);
  assert.equal(back.to, V.publicationDecoded.to);
  assert.equal(back.delegation.hash, V.publicationDecoded.delegation.hash);
  assert.equal(delegationHash(back.delegation), V.relayHashes.C);
  // an unsigned relay, a kind that does not fit, junk
  assert.throws(() => encodeManagerPublication({ chainId: net.chainId, kind: "relay", from: B, to: C, delegation: relC }));
  assert.throws(() => encodeManagerPublication({ chainId: net.chainId, kind: "manager-link", from: B, to: C, delegation: signed }));
  assert.equal(decodeManagerPublication("not json"), null);
  assert.equal(decodeManagerPublication(V.publication.thing.description.replace('"version":2', '"version":1')), null);
});

test("chains are shaped and capped as in the app", () => {
  const signedRelC = { ...relC, signature: AB.signature };
  assert.deepEqual(plain(checkManagerChainShape([signedRelC, AB, linkA], { redeemer: managerOf("C"), config })), V.chainShape.relayToC);
  assert.deepEqual(plain(checkManagerChainShape([AB, linkA], { redeemer: managerOf("B"), config })), V.chainShape.delegation);
  assert.deepEqual(plain(checkManagerChainShape([AB, linkA], { redeemer: managerOf("C"), config })), V.chainShape.wrongRedeemer);
  assert.equal(chainCap([signedRelC, AB, linkA], config)?.toString(), V.chainCap.relayToC);
  assert.equal(chainCap([AB, linkA], config)?.toString(), V.chainCap.delegation);
});

test("shares and the relay plan are the app's", () => {
  for (const row of V.capOf) assert.equal(capOf(BigInt(row.total), row.percent).toString(), row.cap);
  for (const row of V.sharesOfCaps) assert.deepEqual(sharesOfCaps(row.caps.map(BigInt)), row.shares);
  const shares = currentShares([
    { delegate: C, cap: 3n * 10n ** 18n },
    { delegate: D, cap: 10n ** 18n },
  ]);
  assert.deepEqual(shares, V.currentShares);
  assert.deepEqual(currentShares([{ delegate: C, cap: 10n ** 18n }, { delegate: D, cap: 10n ** 18n }, { delegate: C, cap: 2n * 10n ** 18n }]), V.currentSharesTwoDomains);

  const voice = { hash: V.delegationHashes.AB as Hex, owner: A, chain: [A, B], domainId: config.collectionId, cap: 4n * 10n ** 17n };
  const live = (cap: bigint) => [{ hash: ("0x" + "01".repeat(32)) as Hex, parent: voice.hash, delegate: C, domainId: voice.domainId, cap }];
  assert.deepEqual(plain(planRelayChanges({ voices: [voice], shares, live: [] })), V.plans.fresh);
  assert.deepEqual(plain(planRelayChanges({ voices: [voice], shares, live: live(3n * 10n ** 17n) })), V.plans.kept);
  assert.deepEqual(plain(planRelayChanges({ voices: [voice], shares, live: live(4n * 10n ** 17n) })), V.plans.changed);
  assert.deepEqual(plain(planRelayChanges({ voices: [{ ...voice, chain: [A, D, B] }], shares, live: [] })), V.plans.loop);
  assert.deepEqual(plain(planRelayChanges({ voices: [{ ...voice, owner: C }], shares, live: [] })), V.plans.loopOwner);
  assert.deepEqual(plain(planRelayChanges({ voices: [{ ...voice, cap: 1n }], shares, live: [] })), V.plans.zeroCap);
  assert.deepEqual(plain(planRelayChanges({ voices: [voice], shares: [], live: [] })), V.plans.noShares);
});

test("the user operation: call data, hash and handleOps as in the app; the digest is EIP-712 on the account", () => {
  const signedRelC = { ...relC, signature: AB.signature };
  assert.equal(disableRelayCallData(signedRelC), V.callData.disableRelC);
  const op: PackedUserOp = { ...V.userOp.op, nonce: BigInt(V.userOp.op.nonce), preVerificationGas: BigInt(V.userOp.op.preVerificationGas) };
  assert.equal(userOpHash(net.chainId, op), V.userOp.hash);
  assert.deepEqual(plain(handleOpsCall(op, B)), V.userOp.handleOps);
  assert.throws(() => handleOpsCall({ ...op, signature: "0x" }, B));
  const json = JSON.parse(userOpTypedDataJson(op, net.chainId));
  assert.deepEqual(json.domain, { name: "MultiSigDeleGator", version: "1", chainId: net.chainId, verifyingContract: op.sender });
  assert.equal(json.primaryType, "PackedUserOperation");
  assert.equal(json.message.entryPoint, FRAMEWORK.entryPoint);
  assert.equal(BigInt(json.message.nonce), 7n);
  assert.match(userOpDigest(op, net.chainId), /^0x[0-9a-f]{64}$/);
  assert.notEqual(userOpDigest(op, net.chainId), userOpDigest({ ...op, nonce: 8n }, net.chainId));
});

// ───────────────────────────── the gate on the delegation account's calls ─────────────────────────────

const refuses = (fn: () => unknown, code: string, match?: RegExp) =>
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof QuestError, `expected a QuestError, got ${e}`);
    assert.equal(e.code, code);
    if (match) assert.match(e.message, match);
    return true;
  });

test("the only call signed for the delegation account is the revocation of a relay", () => {
  const ctx = { account: managerOf("B"), wallet: B, config };
  const signedRelC = { ...relC, signature: AB.signature };
  const ok = assertAllowedAccountCall(disableRelayCallData(signedRelC), ctx);
  assert.equal(ok.hash, V.relayHashes.C);

  // what a signer of a 1-of-N account could do, and the skill never does
  refuses(() => assertAllowedAccountCall(V.callData.addSignerB, ctx), "call_not_allowed", /addSigner/);
  refuses(() => assertAllowedAccountCall(V.callData.removeSignerB, ctx), "call_not_allowed", /removeSigner/);
  const abi = parseAbi([
    "function replaceSigner(address _oldSigner, address _newSigner)",
    "function updateThreshold(uint256 _threshold)",
    "function reinitialize(uint64 _version, address[] _signers, uint256 _threshold, bool _clearSigners)",
    "function execute((address target, uint256 value, bytes callData) _execution)",
    "function execute(bytes32 _mode, bytes _executionCalldata)",
    "function upgradeToAndCall(address _newImplementation, bytes _data)",
    "function somethingUnknown(uint256 x)",
  ]);
  const calls: [string, Hex][] = [
    ["replaceSigner", encodeFunctionData({ abi, functionName: "replaceSigner", args: [A, C] })],
    ["updateThreshold", encodeFunctionData({ abi, functionName: "updateThreshold", args: [2n] })],
    ["reinitialize", encodeFunctionData({ abi, functionName: "reinitialize", args: [2n, [C], 1n, true] })],
    ["execute", encodeFunctionData({ abi, functionName: "execute", args: [{ target: C, value: 1n, callData: "0x" }] })],
    ["execute", encodeFunctionData({ abi, functionName: "execute", args: [("0x" + "00".repeat(32)) as Hex, "0x1234"] })],
    ["upgradeToAndCall", encodeFunctionData({ abi, functionName: "upgradeToAndCall", args: [C, "0x"] })],
    ["selector", encodeFunctionData({ abi, functionName: "somethingUnknown", args: [1n] })],
  ];
  for (const [name, data] of calls) refuses(() => assertAllowedAccountCall(data, ctx), "call_not_allowed", new RegExp(name));
  refuses(() => assertAllowedAccountCall("0x", ctx), "call_not_allowed");
  refuses(() => assertAllowedAccountCall("0x1234", ctx), "call_not_allowed");

  // disableDelegation, but not of a relay of this account
  refuses(() => assertAllowedAccountCall(disableRelayCallData(signedRelC), { ...ctx, account: managerOf("C") }), "call_not_allowed", /not given by this account/);
  refuses(() => assertAllowedAccountCall(disableRelayCallData(d(V.delegations.BC)), ctx), "call_not_allowed", /member's own delegation/);
  refuses(() => assertAllowedAccountCall(disableRelayCallData({ ...signedRelC, authority: FRAMEWORK.rootAuthority }), ctx), "call_not_allowed", /root delegation/);
  refuses(() => assertAllowedAccountCall(disableRelayCallData({ ...signedRelC, caveats: [] }), ctx), "call_not_allowed", /no Quest terms/);
  // nothing rides along after the call
  refuses(() => assertAllowedAccountCall((disableRelayCallData(signedRelC) + "00".repeat(32)) as Hex, ctx), "call_not_allowed", /plain encoding/);
});

// ───────────────────────────── signer state ─────────────────────────────

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const AGENT: Address = getAddress("0x00000000000000000000000000000000000a6e17");

function signerClient(o: { code?: Hex; impl?: Address; signers?: Address[]; threshold?: bigint; agentCode?: Hex }) {
  const account = managerOf("B");
  return {
    async getCode({ address }: { address: Address }) {
      return address === account ? o.code : address === AGENT ? o.agentCode : undefined;
    },
    async getStorageAt({ slot }: { slot: Hex }) {
      assert.equal(slot, IMPL_SLOT);
      return ("0x" + "00".repeat(12) + (o.impl ?? FRAMEWORK.multiSigDeleGatorImpl).slice(2).toLowerCase()) as Hex;
    },
    async readContract({ functionName }: { functionName: string }) {
      if (functionName === "getThreshold") return o.threshold ?? 1n;
      if (functionName === "getSigners") return o.signers ?? [B];
      throw new Error(`unexpected read ${functionName}`);
    },
  } as any;
}

test("signer state: what the account is and whether the agent key signs for it", async () => {
  const account = managerOf("B");
  const read = (o: Parameters<typeof signerClient>[0]) => readSignerState(signerClient(o), { account, wallet: B, agent: AGENT });

  const absent = await read({});
  assert.equal(absent.deployed, false);
  assert.equal(signerBlock(absent)?.code, "delegation_account_not_deployed");

  const walletOnly = await read({ code: "0x60" });
  assert.deepEqual({ deployed: walletOnly.deployed, genuine: walletOnly.genuine, threshold: walletOnly.threshold, walletIsSigner: walletOnly.walletIsSigner, agentIsSigner: walletOnly.agentIsSigner }, { deployed: true, genuine: true, threshold: 1, walletIsSigner: true, agentIsSigner: false });
  assert.equal(signerBlock(walletOnly)?.code, "signer_required");

  const added = await read({ code: "0x60", signers: [B, C, AGENT.toLowerCase() as Address] });
  assert.equal(added.agentIsSigner, true);
  assert.equal(added.signers.length, 3);
  assert.equal(signerBlock(added), null);

  assert.equal(signerBlock(await read({ code: "0x60", signers: [B, AGENT], threshold: 2n }))?.code, "threshold_not_one");
  // another implementation behind the proxy: nothing is read from it
  const other = await read({ code: "0x60", impl: C, signers: [B, AGENT] });
  assert.equal(other.genuine, false);
  assert.equal(other.agentIsSigner, false);
  assert.equal(signerBlock(other)?.code, "delegation_account_not_genuine");
  // the agent key must stay a plain wallet, whatever else is true
  assert.equal(signerBlock(await read({ code: "0x60", signers: [B, AGENT], agentCode: "0xef0100" }))?.code, "agent_key_has_code");
});

// ───────────────────────────── signing and publishing a relay ─────────────────────────────

const key = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"); // anvil's public test key #1
const typedSign = (json: string) => {
  const t = JSON.parse(json);
  const { EIP712Domain: _d, ...types } = t.types;
  return key.signTypedData({ domain: t.domain, types, primaryType: t.primaryType, message: t.message });
};

test("a relay is signed on the DelegationManager's domain and checked against the account before it is returned", async () => {
  let asked: string | null = null;
  const signature = await typedSign(JSON.stringify(JSON.parse((await import("../src/core/delegation.js")).delegationTypedDataJson(relC, net.chainId))));
  const sign = (json: string) => ((asked = json), { signature, address: key.address });
  const client = (accepts: boolean, hash: Hex = V.relayHashes.C) =>
    ({
      async readContract({ functionName }: { functionName: string }) {
        if (functionName === "getDelegationHash") return hash;
        if (functionName === "isValidSignature") return accepts ? "0x1626ba7e" : "0xffffffff";
        throw new Error(`unexpected read ${functionName}`);
      },
    }) as any;

  const signed = await signRelay(client(true), net, relC, sign);
  assert.equal(signed.hash, V.relayHashes.C);
  assert.equal(signed.signature, signature);
  const doc = JSON.parse(asked!);
  assert.equal(doc.domain.verifyingContract, FRAMEWORK.delegationManager);
  assert.equal(doc.domain.name, "DelegationManager");
  assert.equal(doc.message.delegator, managerOf("B"));

  await assert.rejects(signRelay(client(false), net, relC, sign), (e: any) => e.code === "relay_signature_refused");
  await assert.rejects(signRelay(client(true, ("0x" + "11".repeat(32)) as Hex), net, relC, sign), (e: any) => e.code === "relay_hash_mismatch");
  await assert.rejects(signRelay(client(true), net, relC, () => ({ signature, address: C })), (e: any) => e.code === "relay_bad_signature");
  await assert.rejects(signRelay(client(true), net, { ...relC, signature }, sign), (e: any) => e.code === "relay_already_signed");
});

test("the Quest publisher is asked as the app asks it, naming the agent; refusals and outages are told apart", async () => {
  const publication = { chainId: net.chainId, kind: "relay" as const, from: B, to: C, delegation: { ...d(V.publication.input.delegation), hash: V.relayHashes.C as Hex } };
  const seen: { url: string; init: any }[] = [];
  const answering = (status: number, body: unknown) => (async (url: any, init: any) => (seen.push({ url: String(url), init }), new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))) as typeof fetch;

  const tx = ("0x" + "aa".repeat(32)) as Hex;
  const ok = await askPublisher("https://quest.example", publication, AGENT, answering(200, { publisher: C, tripleId: tx, atoms: [tx], triple: true, transactions: [{ part: "triple", hash: tx }], accountLinks: [] }));
  assert.deepEqual(ok, { kind: "published", tripleId: tx, atoms: [tx], triple: true, transactions: [{ part: "triple", hash: tx }] });
  assert.equal(seen[0]!.url, "https://quest.example" + PUBLISH_PATH);
  assert.equal(seen[0]!.init.method, "POST");
  assert.equal(seen[0]!.init.headers.cookie, `${WALLET_COOKIE}=${AGENT}`);
  assert.deepEqual(JSON.parse(seen[0]!.init.body), { payload: V.publication.thing.description, version: 2 });

  const refused = await askPublisher("https://quest.example", publication, AGENT, answering(403, { error: "You do not sign for this account.", refusal: { kind: "not-a-signer" } }));
  assert.deepEqual(refused, { kind: "refused", status: 403, message: "You do not sign for this account.", refusal: { kind: "not-a-signer" } });
  assert.equal((await askPublisher("https://quest.example", publication, AGENT, answering(429, { error: "Too many." }))).kind, "refused");
  assert.equal((await askPublisher("https://quest.example", publication, AGENT, answering(503, { error: "Not configured." }))).kind, "unavailable");
  assert.equal((await askPublisher("https://quest.example", publication, AGENT, answering(200, { hello: "world" }))).kind, "unavailable");
  const down = await askPublisher("https://quest.example", publication, AGENT, (async () => Promise.reject(new Error("connect ECONNREFUSED"))) as typeof fetch);
  assert.equal(down.kind, "unavailable");
});

// ───────────────────────────── what the member was asked ─────────────────────────────

test("a carried voice is new until answered; a no is asked again only when the delegates changed", () => {
  const voice = { hash: V.delegationHashes.AB as Hex, owner: A, from: A };
  const other = { hash: V.delegationHashes.BC as Hex, owner: D, from: D };
  const empty: VoicesMemory = { version: 1, voices: {} };
  const delegates = delegatesKey([
    { delegate: D, percent: 25 },
    { delegate: C, percent: 75 },
  ]);
  assert.deepEqual(delegates, [C.toLowerCase(), D.toLowerCase()]);

  // never seen: asked
  assert.deepEqual(needsAnswer(undefined, delegates), { ask: true });
  // seen is not answered: still asked at the next interaction
  const seen = rememberSeen(empty, [voice], "2026-01-01T00:00:00.000Z");
  const key = voice.hash.toLowerCase();
  assert.equal(seen.voices[key]!.firstSeenAt, "2026-01-01T00:00:00.000Z");
  assert.equal(seen.lastCheckedAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(needsAnswer(seen.voices[key], delegates), { ask: true });
  assert.deepEqual(empty.voices, {}, "the memory given is not changed");
  // seen again later: the first sight is kept, a second voice joins
  const again = rememberSeen(seen, [voice, other], "2026-01-02T00:00:00.000Z");
  assert.equal(again.voices[key]!.firstSeenAt, "2026-01-01T00:00:00.000Z");
  assert.equal(again.voices[other.hash.toLowerCase()]!.firstSeenAt, "2026-01-02T00:00:00.000Z");

  // a no is remembered, with its date and the delegates of that day
  const declined = rememberAnswer(again, voice, "declined", delegates, "2026-01-03T00:00:00.000Z");
  const mem = declined.voices[key]!;
  assert.equal(mem.answer, "declined");
  assert.equal(mem.declinedAt, "2026-01-03T00:00:00.000Z");
  assert.equal(mem.firstSeenAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(needsAnswer(mem, delegates), { ask: false });
  // the other voice was not answered by that
  assert.deepEqual(needsAnswer(declined.voices[other.hash.toLowerCase()], delegates), { ask: true });
  // something changed: another delegate, or one fewer
  assert.deepEqual(needsAnswer(mem, [...delegates, B.toLowerCase()].sort()), { ask: true, because: "delegates_changed" });
  assert.deepEqual(needsAnswer(mem, [C.toLowerCase()]), { ask: true, because: "delegates_changed" });

  // a yes is not asked again, whoever the delegates become; it replaces the no
  const relayed = rememberAnswer(declined, voice, "relayed", delegates, "2026-01-04T00:00:00.000Z");
  assert.equal(relayed.voices[key]!.answer, "relayed");
  assert.equal(relayed.voices[key]!.relayedAt, "2026-01-04T00:00:00.000Z");
  assert.equal(relayed.voices[key]!.declinedAt, undefined);
  assert.deepEqual(needsAnswer(relayed.voices[key], [C.toLowerCase()]), { ask: false });
});
