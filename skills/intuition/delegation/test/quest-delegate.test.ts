/**
 * `quest-delegate`, offline: the member's own delegations, held to the Quest app's own functions.
 *
 * `quest-delegate-vectors.json` was produced by running the app's code on fixed inputs
 * (`quest-delegate-vectors.gen.mjs`, bun, read-only): the delegation `buildDelegation` builds, its hash,
 * digest and typed data, its refusals, the published payload, the revocation call, the plan of a save
 * (`planDelegateChanges`, `planSave`) and the loop check must come out identical here. Then what only the
 * skill has: the two gates on what the agent key signs, and the whole run (plan, revoke, sign, publish,
 * resume) against a stand-in chain, indexer and publisher.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, hashTypedData, hexToBytes, keccak256, parseAbi, parseEther, recoverAddress, serializeSignature, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entryPointAbi } from "../src/core/abi.js";
import { delegationDigest, delegationHash, delegationTypedDataJson, type Delegation } from "../src/core/delegation.js";
import { FRAMEWORK, NETWORKS } from "../src/core/networks.js";
import { DelegationPublishStopped, allocationRows, applyAllocation, parseTo, planAllocation, refusedDelegates, type Allocation, type DelegateDeps, type OwnCurrent } from "../src/core/quest-delegate.js";
import type { CarriedVoice, GivenDelegation, SignedRelay } from "../src/core/quest-published.js";
import { PUBLISH_PATH, UNPUBLISH_PATH, WALLET_COOKIE, assertAllowedAccountCall, assertAllowedOwnDelegation, disableRelayCallData, signOwnDelegation, userOpDigest, userOpHash, type OwnDelegationContext, type PackedUserOp } from "../src/core/quest-signer.js";
import type { VoiceState } from "../src/core/quest-state.js";
import { buildDelegation, capOf, decodeManagerPublication, delegationTerms, encodeLinkedTerms, encodeManagerPublication, findCycle, planDelegateChanges, planRelayChanges, questConfig, sharesByDelegate, type SignedDelegation } from "../src/core/quest-voice.js";
import { QuestError, agentDelegationAccount } from "../src/core/quest.js";
import { loadOwnDelegations } from "../src/core/store.js";

/** Each stand-in world keeps its own records: what the agent signed is remembered per home folder. */
const freshHome = () => (process.env.INTUITION_HOME = mkdtempSync(join(tmpdir(), "intuition-quest-delegate-unit-")));
freshHome();

const V = JSON.parse(readFileSync(new URL("./quest-delegate-vectors.json", import.meta.url), "utf8"));
const net = NETWORKS.testnet;
const config = questConfig(net);
const { A, B, C, D } = V.wallets as Record<string, Address>;
const d = (j: any): Delegation => ({ delegate: j.delegate, delegator: j.delegator, authority: j.authority, caveats: j.caveats, salt: BigInt(j.salt), signature: j.signature });
/** bigint → decimal string, the way the vectors were written. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
const managerOf = (k: string): Address => V.accounts[k].manager;
const linkA = d(V.managerLinks.A);
const linkB = d(V.managerLinks.B);
const toB = d(V.delegations.toB);
const toD = d(V.delegations.toD);
const E18 = 10n ** 18n;
const col = config.collectionId;

const refuses = (fn: () => unknown, code: string, match?: RegExp) =>
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof QuestError, `expected a QuestError, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (match) assert.match(e.message, match);
    return true;
  });
const rejects = (p: Promise<unknown>, code: string, match?: RegExp) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof QuestError, `expected a QuestError, got ${e}`);
    assert.equal(e.code, code, e.message);
    if (match) assert.match(e.message, match);
    return true;
  });

// ───────────────────────────── the app's own output ─────────────────────────────

test("the deployment the vectors were made for is the skill's", () => {
  assert.equal(V.chainId, net.chainId);
  assert.equal(V.config.enforcer, config.enforcer);
  assert.equal(V.config.collectionId, config.collectionId);
});

test("buildDelegation builds the app's delegation of an own voice, bit for bit", () => {
  const base = { config, managerLink: linkA, domainId: col };
  const b = buildDelegation({ ...base, delegateManager: managerOf("B"), delegateLink: V.delegateLinks.B.delegateLink, capPerQuest: capOf(E18, 60), salt: toB.salt });
  assert.deepEqual(plain(b), plain(toB));
  assert.equal(delegationHash(b), V.hashes.toB);
  assert.equal(delegationDigest(b, net.chainId), V.digests.toB);
  // the EIP-712 document handed to the agent key is the one the app's browser key signs
  const doc = JSON.parse(delegationTypedDataJson(b, net.chainId));
  assert.deepEqual(doc.domain, V.typedData.toB.domain);
  assert.equal(doc.primaryType, V.typedData.toB.primaryType);
  assert.deepEqual({ Caveat: doc.types.Caveat, Delegation: doc.types.Delegation }, V.typedData.toB.types);
  const { EIP712Domain: _domain, ...types } = doc.types;
  assert.equal(hashTypedData({ domain: doc.domain, types, primaryType: doc.primaryType, message: doc.message }), V.digests.toB);

  // a delegate that has not onboarded: no delegate link
  const dd = buildDelegation({ ...base, delegateManager: managerOf("D"), delegateLink: null, capPerQuest: capOf(E18, 40), salt: toD.salt });
  assert.deepEqual(plain(dd), plain(toD));
  assert.equal(delegationHash(dd), V.hashes.toD);
  assert.equal(delegationDigest(dd, net.chainId), V.digests.toD);
  assert.deepEqual(plain(delegationTerms(dd, config)), V.terms.toD);

  const e = buildDelegation({ config, managerLink: linkA, delegateManager: managerOf("B"), delegateLink: V.delegateLinks.B.delegateLink, domainId: V.config.bestOfId, capPerQuest: 7n, expiresAt: 2_000_000_000n, salt: BigInt(V.delegations.withExpiry.salt) });
  assert.equal(delegationHash(e), V.hashes.withExpiry);
  // without a salt each delegation is new: a disabled hash is never signed again
  assert.notEqual(delegationHash(buildDelegation({ ...base, delegateManager: managerOf("B"), delegateLink: null, capPerQuest: 1n })), delegationHash(buildDelegation({ ...base, delegateManager: managerOf("B"), delegateLink: null, capPerQuest: 1n })));
});

test("buildDelegation refuses what the app refuses, in the app's words", () => {
  const base = { config, managerLink: linkA, delegateManager: managerOf("B"), delegateLink: null, domainId: col, capPerQuest: 1n };
  const says = (key: string, fn: () => unknown) => assert.throws(fn, (e: any) => e.message === V.buildErrors[key], key);
  for (const key of Object.keys(V.buildErrors)) assert.notEqual(V.buildErrors[key], "no error", key);
  says("capZero", () => buildDelegation({ ...base, capPerQuest: 0n }));
  says("ownManager", () => buildDelegation({ ...base, delegateManager: managerOf("A") }));
  says("ownWallet", () => buildDelegation({ ...base, delegateManager: A }));
  says("ownVotingAccount", () => buildDelegation({ ...base, delegateManager: V.accounts.A.votingAccount }));
  says("zeroDelegate", () => buildDelegation({ ...base, delegateManager: zeroAddress }));
  says("anyDelegate", () => buildDelegation({ ...base, delegateManager: "0x0000000000000000000000000000000000000a11" }));
  says("notAManagerLink", () => buildDelegation({ ...base, managerLink: toB }));
  says("zeroDomain", () => buildDelegation({ ...base, domainId: zeroHash }));
  says("badExpiry", () => buildDelegation({ ...base, expiresAt: 0n }));
});

test("an own delegation is published and revoked as the app publishes and revokes it", () => {
  const signed = { ...toB, signature: ("0x" + "ab".repeat(65)) as Hex };
  assert.deepEqual(encodeManagerPublication({ chainId: net.chainId, kind: "delegation", from: A, to: B, delegation: signed }), V.publication.thing);
  assert.equal(disableRelayCallData(signed), V.disableToB);
});

const planInput = (c: any) => ({ total: BigInt(c.total), rows: c.rows, current: c.current.map((x: any) => ({ ...x, cap: BigInt(x.cap) })) });

test("the plan of a save is the app's: what is kept, revoked, signed, and every refusal in its words", () => {
  for (const [name, c] of Object.entries(V.planCases as Record<string, any>)) assert.deepEqual(plain(planDelegateChanges(planInput(c.input))), c.plan, name);
  // the cases cover both outcomes
  assert.equal(V.planCases.unchanged.plan.sign.length + V.planCases.unchanged.plan.revoke.length, 0);
  assert.equal(V.planCases.not100.plan.kind, "invalid");
});

test("what the profile's Save would do to the relays is what the follow-up plans", () => {
  for (const [name, c] of Object.entries(V.saveCases as Record<string, any>)) {
    const input = planInput(c.input);
    const own = planDelegateChanges(input);
    assert.equal(own.kind, "ok");
    const voices = c.input.voices.map((v: any) => ({ ...v, cap: BigInt(v.cap) }));
    const relays = c.input.relays.map((r: any) => ({ ...r, cap: BigInt(r.cap) }));
    const passed = planRelayChanges({ voices, shares: sharesByDelegate(input.rows), live: relays });
    if (own.kind !== "ok") continue;
    assert.deepEqual(plain({ revoke: own.revoke, sign: own.sign, revokeRelays: passed.revoke, signRelays: passed.sign, skipped: passed.skipped }), { revoke: c.plan.revoke, sign: c.plan.sign, revokeRelays: c.plan.revokeRelays, signRelays: c.plan.signRelays, skipped: c.plan.skipped }, name);
  }
});

test("the loop check is the app's", () => {
  for (const c of V.cycles.cases) assert.deepEqual(findCycle(V.cycles.edges, c.proposed), c.check, `${c.proposed.from} → ${c.proposed.to}`);
});

// ───────────────────────────── what the member asked ─────────────────────────────

test("--to takes an exact address and a share; a name is sent back to be resolved and confirmed", () => {
  assert.deepEqual(parseTo(`${B}=60`), { delegate: B, percent: 60 });
  assert.deepEqual(parseTo(`${B.toLowerCase()} = 33.33%`), { delegate: getAddress(B), percent: 33.33 });
  refuses(() => parseTo("zet.box=60"), "name_not_resolved", /resolve it, show the member the address/);
  refuses(() => parseTo("wieedze.eth=40"), "name_not_resolved");
  refuses(() => parseTo("0x1234=60"), "bad_argument", /not a valid address/);
  refuses(() => parseTo("0x52908400098527886E0F7030069857D2E4169EE7".replace("E7", "e7") + "=60"), "bad_argument"); // a broken checksum
  refuses(() => parseTo(B), "bad_argument");
  refuses(() => parseTo(`${B}=sixty`), "bad_argument");
  refuses(() => parseTo(`${B}=33.333`), "bad_argument", /two decimals/);
  refuses(() => parseTo(`${B}=-5`), "bad_argument");
});

test("the rows are the editor's: one per delegate, every quest, linked to the live delegation it starts from", () => {
  const cur = (hash: string, delegate: Address, cap: bigint, extra: Partial<OwnCurrent> = {}): OwnCurrent => ({ hash: hash as Hex, delegate, domainId: col, cap, delegation: { ...toB, hash: hash as Hex }, tripleId: null, publishedAt: null, expired: false, indexed: true, ...extra });
  const h = (n: number) => "0x" + n.toString(16).padStart(2, "0").repeat(32);
  const live = [cur(h(1), B, 6n * 10n ** 17n), cur(h(2), C, 4n * 10n ** 17n), cur(h(3), B, 5n, { domainId: V.config.bestOfId }), cur(h(7), B, 5n * 10n ** 17n), cur(h(8), D, 1n, { expired: true })];
  const alloc: Allocation = { total: E18, delegates: [{ delegate: B, percent: 50 }, { delegate: D, percent: 50 }] };
  assert.deepEqual(allocationRows(alloc, live, col), [
    { delegate: B, percent: 50, domainId: col, current: h(7) }, // of B's two for every quest, the one that already gives 0.5
    { delegate: D, percent: 50, domainId: col }, // an expired delegation is not a starting point
  ]);
  const plan = planDelegateChanges({ total: alloc.total, rows: allocationRows(alloc, live, col), current: live });
  assert.equal(plan.kind, "ok");
  if (plan.kind === "ok") {
    // B's duplicate, B's single-quest one, C (left out) and D's expired one all stop; only D is signed
    assert.deepEqual(plan.revoke.map((c) => c.hash).sort(), [h(1), h(2), h(3), h(8)]);
    assert.deepEqual(plain(plan.sign), [{ delegate: D, domainId: col, cap: (5n * 10n ** 17n).toString() }]);
  }
});

// ───────────────────────────── the gates ─────────────────────────────

const AGENT_KEY = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"); // anvil's public test key #1
const AGENT = AGENT_KEY.address;
const signedSig = ("0x" + "ab".repeat(65)) as Hex;

test("the account call gate: an own delegation is revoked only when its hash is on the list; nothing else opens", () => {
  const ctx = { account: managerOf("A"), wallet: A, config };
  const own = { ...toB, signature: signedSig };
  const call = disableRelayCallData(own);
  // not asked: refused as before
  refuses(() => assertAllowedAccountCall(call, ctx), "call_not_allowed", /member's own delegation/);
  refuses(() => assertAllowedAccountCall(call, { ...ctx, ownRevocations: [] }), "call_not_allowed");
  refuses(() => assertAllowedAccountCall(call, { ...ctx, ownRevocations: [V.hashes.toD] }), "call_not_allowed", /not one this command was asked/);
  // asked: allowed, and told apart from a relay
  const ok = assertAllowedAccountCall(call, { ...ctx, ownRevocations: [V.hashes.toD, V.hashes.toB.toUpperCase().replace("0X", "0x")] });
  assert.deepEqual({ hash: ok.hash, own: ok.own }, { hash: V.hashes.toB, own: true });

  // the list opens nothing else
  const open = { ...ctx, ownRevocations: [V.hashes.toB, V.hashes.toD, V.managerLinkHashes.A] as Hex[] };
  const abi = parseAbi([
    "function addSigner(address _newSigner)",
    "function removeSigner(address _oldSigner)",
    "function replaceSigner(address _oldSigner, address _newSigner)",
    "function updateThreshold(uint256 _threshold)",
    "function execute((address target, uint256 value, bytes callData) _execution)",
    "function upgradeToAndCall(address _newImplementation, bytes _data)",
    "function enableDelegation((address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature) _delegation)",
  ]);
  const calls: [string, Hex][] = [
    ["addSigner", encodeFunctionData({ abi, functionName: "addSigner", args: [C] })],
    ["removeSigner", encodeFunctionData({ abi, functionName: "removeSigner", args: [A] })],
    ["replaceSigner", encodeFunctionData({ abi, functionName: "replaceSigner", args: [A, C] })],
    ["updateThreshold", encodeFunctionData({ abi, functionName: "updateThreshold", args: [2n] })],
    ["execute", encodeFunctionData({ abi, functionName: "execute", args: [{ target: C, value: 1n, callData: "0x" }] })],
    ["upgradeToAndCall", encodeFunctionData({ abi, functionName: "upgradeToAndCall", args: [C, "0x"] })],
    ["enableDelegation", encodeFunctionData({ abi, functionName: "enableDelegation", args: [own] })],
  ];
  for (const [name, data] of calls) refuses(() => assertAllowedAccountCall(data, open), "call_not_allowed", new RegExp(name));
  // the manager link itself (root authority) is never revoked by the skill, listed or not: that is "revoke everything"
  refuses(() => assertAllowedAccountCall(disableRelayCallData(linkA), { ...open, account: linkA.delegator }), "call_not_allowed", /root delegation/);
  // another account's delegation, extra bytes
  refuses(() => assertAllowedAccountCall(call, { ...open, account: managerOf("B") }), "call_not_allowed", /not given by this account/);
  refuses(() => assertAllowedAccountCall((call + "00".repeat(32)) as Hex, open), "call_not_allowed", /plain encoding/);
});

const gateFor = async (allowed: OwnDelegationContext["allowed"]): Promise<OwnDelegationContext> => ({ account: managerOf("A"), wallet: A, config, managerLink: V.managerLinkHashes.A, allowed, refused: (await refusedDelegates(A, AGENT)).map((r) => r.address) });

test("the signature gate: only the member's own voice, to the delegates and caps asked, is ever signed", async () => {
  const asked = [
    { delegateManager: managerOf("B"), delegateLink: V.delegateLinks.B.delegateLink as Hex, cap: capOf(E18, 60) },
    { delegateManager: managerOf("D"), delegateLink: zeroHash, cap: capOf(E18, 40) },
  ];
  const gate = await gateFor(asked);
  assert.deepEqual(assertAllowedOwnDelegation(toB, gate), { hash: V.hashes.toB, cap: capOf(E18, 60), delegateManager: managerOf("B") });
  assert.equal(assertAllowedOwnDelegation(toD, gate).hash, V.hashes.toD);

  const no = (x: Delegation, match: RegExp, g = gate) => refuses(() => assertAllowedOwnDelegation(x, g), "delegation_not_allowed", match);
  const terms = (t: Partial<{ wallet: Address; domainId: Hex; capPerQuest: bigint; delegateLink: Hex }>) => [{ enforcer: config.enforcer, terms: encodeLinkedTerms({ wallet: A, domainId: col, capPerQuest: capOf(E18, 60), delegateLink: V.delegateLinks.B.delegateLink, ...t }), args: "0x" as Hex }];
  no({ ...toB, signature: signedSig }, /already signed/);
  no({ ...toB, delegator: managerOf("B") }, /not given by the member's delegation account/);
  no({ ...toB, authority: FRAMEWORK.rootAuthority }, /live manager link/);
  no({ ...toB, authority: V.managerLinkHashes.B }, /live manager link/);
  // not asked: another delegate, another cap, another delegate link
  no({ ...toB, delegate: managerOf("C") }, /not what the member asked for/);
  no({ ...toB, caveats: terms({ capPerQuest: capOf(E18, 61) }) }, /not what the member asked for/);
  no({ ...toB, caveats: terms({ delegateLink: zeroHash }) }, /not what the member asked for/);
  no(toB, /not what the member asked for/, await gateFor([]));
  // not the member's voice, not every quest, more or other caveats
  no({ ...toB, caveats: terms({ wallet: C }) }, /another wallet/);
  no({ ...toB, caveats: terms({ domainId: V.config.bestOfId }) }, /every quest/);
  no({ ...toB, caveats: [] }, /caveats/);
  no({ ...toB, caveats: [...toB.caveats, { enforcer: FRAMEWORK.enforcers.timestamp, terms: ("0x" + "00".repeat(31) + "01") as Hex, args: "0x" }] }, /caveats/);
  no({ ...toB, caveats: [{ ...toB.caveats[0]!, enforcer: FRAMEWORK.enforcers.timestamp }] }, /caveats/);
  no({ ...toB, caveats: [{ ...toB.caveats[0]!, terms: linkA.caveats[0]!.terms }] }, /not a delegation's/);
  // never to the member's own wallet or accounts, the agent's, nobody, anybody — even if a caller listed them
  const mine = await refusedDelegates(A, AGENT);
  assert.deepEqual(
    mine.map((m) => m.address),
    [zeroAddress, "0x0000000000000000000000000000000000000a11", A, AGENT, V.accounts.A.votingAccount, ...mine.slice(5, 10).map((m) => m.address), getAddress((await agentDelegationAccount(A)).address)],
  );
  assert.equal(mine[5]!.address, managerOf("A"));
  for (const { address } of mine) {
    const widened = await gateFor([{ delegateManager: address, delegateLink: V.delegateLinks.B.delegateLink, cap: capOf(E18, 60) }]);
    no({ ...toB, delegate: address }, /names no delegate|own wallet or account/, widened);
  }

  // signOwnDelegation runs the gate before the key is asked
  let asks = 0;
  const sign = () => (asks++, { signature: signedSig, address: AGENT });
  await rejects(signOwnDelegation({ readContract: async () => assert.fail("no read before the gate") } as any, net, { ...toB, delegate: managerOf("C") }, gate, sign), "delegation_not_allowed");
  assert.equal(asks, 0);
});

// ───────────────────────────── the whole run, against stand-ins ─────────────────────────────

/** The agent key signs an EIP-712 document, synchronously as OWS does. */
const agentSign = (json: string) => {
  const t = JSON.parse(json);
  const { EIP712Domain: _d, ...types } = t.types;
  const digest = hashTypedData({ domain: t.domain, types, primaryType: t.primaryType, message: t.message });
  const s = secp256k1.sign(hexToBytes(digest), hexToBytes("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"));
  return { signature: serializeSignature({ r: toHex(s.r, { size: 32 }), s: toHex(s.s, { size: 32 }), yParity: s.recovery }), address: AGENT };
};

const userOpEvent = parseAbi(["event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"]);
const accountDisable = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "function disableDelegation(Delegation delegation)",
]);

type World = ReturnType<typeof world>;

/** A stand-in chain, indexer and publisher: just what the run reads and writes, with a log of what happened in order. */
function world(o: { votingBalance?: bigint; publisher?: "up" | "down" | "refuses"; graph?: { managerLinks?: Record<string, Delegation>; delegations?: { from: Address; to: Address; delegation: Delegation }[] } } = {}) {
  freshHome();
  const w = {
    disabled: new Set<string>(),
    log: [] as string[],
    signed: [] as any[],
    published: [] as { cookie: string; body: any; publication: NonNullable<ReturnType<typeof decodeManagerPublication>> }[],
    unpublished: [] as Hex[][],
    publisher: o.publisher ?? "up",
    votingBalance: o.votingBalance ?? E18,
  };
  const atomId = (wallet: string) => keccak256(toHex(getAddress(wallet)));
  const client = {
    async readContract({ functionName, args }: { functionName: string; args: any[] }) {
      switch (functionName) {
        case "calculateAtomId":
          return keccak256(args[0]);
        case "disabledDelegations":
          return w.disabled.has(args[0].toLowerCase());
        case "isValidSignature":
          // the account accepts its signers' signatures: here the agent key (and the fixed stand-in signature of the fixtures)
          return args[1] === signedSig || (await recoverAddress({ hash: args[0], signature: args[1] }).catch(() => null)) === AGENT ? "0x1626ba7e" : "0xffffffff";
        case "getDelegationHash":
          return delegationHash(args[0]);
        case "getNonce":
          return 0n;
        case "getPackedUserOperationTypedDataHash":
          return userOpDigest(args[0], net.chainId);
        case "isTermCreated":
          return true;
        default:
          throw new Error(`unexpected read ${functionName}`);
      }
    },
    async verifyTypedData() {
      return true;
    },
    async call() {
      return { data: "0x" };
    },
    async getCode() {
      return "0x60";
    },
    async getBalance() {
      return w.votingBalance;
    },
  } as any;
  const send = async (call: { to: Address; data: Hex }) => {
    assert.equal(call.to, FRAMEWORK.entryPoint);
    const [ops, beneficiary] = decodeFunctionData({ abi: entryPointAbi, data: call.data }).args as [PackedUserOp[], Address];
    assert.equal(beneficiary, AGENT);
    const op = ops[0]!;
    // the account's own check: one of its signers signed this very operation
    assert.equal(await recoverAddress({ hash: userOpDigest(op, net.chainId), signature: op.signature }), AGENT);
    const revoked = decodeFunctionData({ abi: accountDisable, data: op.callData }).args[0] as Delegation;
    const hash = delegationHash(revoked);
    w.disabled.add(hash.toLowerCase());
    w.log.push(`revoke ${hash}`);
    const topics = encodeEventTopics({ abi: userOpEvent, eventName: "UserOperationEvent", args: { userOpHash: userOpHash(net.chainId, op), sender: op.sender, paymaster: zeroAddress } }) as [Hex, ...Hex[]];
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [op.nonce, true, 1n, 1n]);
    return { hash: keccak256(call.data), status: "success" as const, logs: [{ address: FRAMEWORK.entryPoint, data, topics }] };
  };
  const fetchFn = (async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (String(url).endsWith(UNPUBLISH_PATH)) {
      w.unpublished.push(body.tripleIds);
      w.log.push(`unpublish ${body.tripleIds.length}`);
      return new Response(JSON.stringify({ withdrawals: [] }), { status: 200 });
    }
    assert.ok(String(url).endsWith(PUBLISH_PATH));
    if (w.publisher === "down") throw new Error("connect ECONNREFUSED");
    if (w.publisher === "refuses") return new Response(JSON.stringify({ error: "You do not sign for this account.", refusal: { kind: "not-a-signer" } }), { status: 403 });
    const publication = decodeManagerPublication(body.payload)!;
    w.published.push({ cookie: init.headers.cookie, body, publication });
    w.log.push(`publish ${publication.delegation.hash}`);
    const tripleId = keccak256(publication.delegation.hash);
    return new Response(JSON.stringify({ publisher: config.publisher, tripleId, atoms: ["delegation"], triple: true, transactions: [{ part: "triple", hash: keccak256(tripleId) }] }), { status: 200 });
  }) as typeof fetch;
  /** The indexer: the manager links and delegations of `o.graph`, in the shapes the skill queries. */
  const gql = async (query: string, vars: any) => {
    const where = vars.where;
    if (query.includes("QuestManagerLinks")) {
      const hit = Object.entries(o.graph?.managerLinks ?? {}).find(([wallet]) => atomId(wallet) === where.subject_id._eq);
      if (!hit) return { triples: [] };
      const [wallet, link] = hit;
      return { triples: [{ term_id: keccak256(delegationHash(link)), created_at: "2026-01-01T00:00:00Z", creator_id: wallet, positions: [], object: { value: { thing: { description: encodeManagerPublication({ chainId: net.chainId, kind: "manager-link", from: wallet as Address, to: wallet as Address, delegation: link }).description } } } }] };
    }
    if (query.includes("QuestDelegations")) {
      return {
        triples: (o.graph?.delegations ?? []).map((p) => ({
          term_id: keccak256(delegationHash(p.delegation)),
          created_at: "2026-01-02T00:00:00Z",
          creator_id: p.from,
          positions: [],
          subject: { value: { thing: { description: encodeManagerPublication({ chainId: net.chainId, kind: "delegation", from: p.from, to: p.to, delegation: p.delegation }).description } } },
          object: { data: p.to },
        })),
      };
    }
    throw new Error("unexpected query");
  };
  const deps: DelegateDeps = { net, client, sign: (json) => (w.signed.push(JSON.parse(json)), w.log.push("sign"), agentSign(json)), send: send as any, origin: "https://quest.example", fetchFn };
  const signedLink: SignedDelegation = { ...linkA, hash: V.managerLinkHashes.A };
  const state = (over: Partial<VoiceState> = {}): VoiceState => ({
    ctx: { gql, client, config, predicateId: ("0x" + "d7".repeat(32)) as Hex },
    wallet: A,
    agent: AGENT,
    active: { kind: "linked", manager: { wallet: A, version: 1, address: managerOf("A") }, link: signedLink, delegateLink: V.managerLinkHashes.A },
    signer: null,
    block: null,
    delegations: [],
    expired: [],
    shares: [],
    voices: [],
    unusable: [],
    relays: [],
    plans: new Map(),
    now: 1_800_000_000n,
    ...over,
  });
  return { ...w, w, deps, state };
}

/** What the indexer would show for the delegations the stand-in publisher took and the chain has not disabled. */
const given = (w: World): GivenDelegation[] =>
  w.published
    .filter((p) => !w.w.disabled.has(p.publication.delegation.hash.toLowerCase()))
    .map((p) => {
      const t = delegationTerms(p.publication.delegation, config)!;
      return { hash: p.publication.delegation.hash, delegate: p.publication.to, domainId: t.domainId, cap: t.capPerQuest, expiresAt: null, publishedAt: "2026-01-02T00:00:00Z", tripleId: keccak256(p.publication.delegation.hash), delegation: p.publication.delegation };
    });

const ask = (total: string, ...to: [Address, number][]): Allocation => ({ total: parseEther(total), delegates: to.map(([delegate, percent]) => ({ delegate, percent })) });

test("a first allocation: the delegations the app would build are signed by the agent key and published as the member's", async () => {
  const w = world({ graph: { managerLinks: { [B]: linkB } } });
  const plan = await planAllocation(w.deps, w.state(), ask("1", [B, 60], [D, 40]));
  assert.equal(plan.revoke.length, 0);
  assert.deepEqual(plan.sign.map((s) => [s.to, s.percent, s.cap, s.toManager, s.delegateLink]), [
    [B, 60, capOf(E18, 60), managerOf("B"), V.delegateLinks.B.delegateLink], // B has onboarded: its live manager link is named
    [D, 40, capOf(E18, 40), managerOf("D"), null], // D has not
  ]);
  // but for their salt, exactly the app's delegations
  assert.equal(delegationHash({ ...plan.sign[0]!.unsigned, salt: toB.salt }), V.hashes.toB);
  assert.equal(delegationHash({ ...plan.sign[1]!.unsigned, salt: toD.salt }), V.hashes.toD);
  assert.equal(w.signed.length, 0, "planning signs nothing");

  const done = await applyAllocation(w.deps, w.state(), plan);
  assert.equal(w.signed.length, 2);
  assert.equal(w.signed[0].domain.name, "DelegationManager");
  assert.equal(w.signed[0].domain.verifyingContract, FRAMEWORK.delegationManager);
  assert.deepEqual(done.signed.map((s) => [s.to, s.share, s.capPerQuest, s.signedNow, s.claimOnChain]), [
    [B, 60, "0.6", true, true],
    [D, 40, "0.4", true, true],
  ]);
  assert.deepEqual(done.revoked, []);
  // the publisher got the app's payload: version 2, a delegation, from the member's wallet to the delegate's wallet, asked by the agent
  for (const [i, to] of [B, D].entries()) {
    const p = w.published[i]!;
    assert.equal(p.cookie, `${WALLET_COOKIE}=${AGENT}`);
    assert.equal(p.body.version, 2);
    assert.deepEqual({ kind: p.publication.kind, from: p.publication.from, to: p.publication.to, chainId: p.publication.chainId }, { kind: "delegation", from: A, to, chainId: net.chainId });
    const signed = p.publication.delegation;
    assert.equal(signed.delegator, managerOf("A"));
    assert.equal(signed.authority, V.managerLinkHashes.A);
    assert.equal(await recoverAddress({ hash: delegationDigest(signed, net.chainId), signature: signed.signature }), AGENT);
    // the payload is byte for byte what the app's encoder writes for that signed delegation
    assert.equal(p.body.payload, encodeManagerPublication({ chainId: net.chainId, kind: "delegation", from: A, to, delegation: signed }).description);
    assert.deepEqual(Object.keys(JSON.parse(p.body.payload)), Object.keys(JSON.parse(V.publication.thing.description)));
    assert.deepEqual(Object.keys(JSON.parse(p.body.payload).delegation), Object.keys(JSON.parse(V.publication.thing.description).delegation));
  }
  const records = Object.values(loadOwnDelegations(net.chainId, A).delegations);
  assert.deepEqual(records.map((r) => r.state), ["published", "published"]);

  // run again at once, before the indexer shows them: nothing is signed twice
  const again = await planAllocation(w.deps, w.state(), ask("1", [B, 60], [D, 40]));
  assert.deepEqual([again.revoke.length, again.sign.length, again.kept.length], [0, 0, 2]);
  assert.equal(again.current.every((c) => !c.indexed), true);
  // and once the indexer shows them: still nothing
  const indexed = await planAllocation(w.deps, w.state({ delegations: given(w) }), ask("1", [B, 60], [D, 40]));
  assert.deepEqual([indexed.revoke.length, indexed.sign.length, indexed.kept.length], [0, 0, 2]);
  assert.equal(indexed.current.every((c) => c.indexed), true);
  assert.equal(w.signed.length, 2);
});

test("changing it: what no longer matches is revoked first, then the new ones are signed; removing one or all only revokes", async () => {
  const w = world();
  await applyAllocation(w.deps, w.state(), await planAllocation(w.deps, w.state(), ask("1", [B, 60], [C, 40])));
  const first = given(w);
  w.w.log.length = 0;

  // new shares: both change
  let state = w.state({ delegations: given(w) });
  let plan = await planAllocation(w.deps, state, ask("1", [B, 70], [C, 30]));
  assert.deepEqual(plan.revoke.map((c) => c.hash).sort(), first.map((g) => g.hash).sort());
  assert.deepEqual(plan.sign.map((s) => [s.to, s.cap]), [[B, capOf(E18, 70)], [C, capOf(E18, 30)]]);
  let done = await applyAllocation(w.deps, state, plan);
  assert.deepEqual(w.log.map((l) => l.split(" ")[0]), ["sign", "revoke", "sign", "revoke", "unpublish", "sign", "publish", "sign", "publish"]);
  assert.deepEqual(w.unpublished, [first.map((g) => g.tripleId)]);
  assert.equal(done.revoked.length, 2);
  assert.equal(done.unpublishAsked, true);
  for (const g of first) assert.ok(w.disabled.has(g.hash.toLowerCase()));
  assert.equal(given(w).length, 2);

  // a new cap with the same shares: both change again; the same caps asked another way: nothing does
  state = w.state({ delegations: given(w) });
  assert.deepEqual([(await planAllocation(w.deps, state, ask("2", [B, 70], [C, 30]))).revoke.length, (await planAllocation(w.deps, state, ask("2", [B, 70], [C, 30]))).sign.length], [2, 2]);
  plan = await planAllocation(w.deps, state, ask("1.0", [C, 30], [B, 70]));
  assert.deepEqual([plan.revoke.length, plan.sign.length], [0, 0]);

  // one delegate removed, the other keeping its cap: one revocation, no signature
  const signedBefore = w.signed.length;
  plan = await planAllocation(w.deps, state, ask("0.7", [B, 100]));
  assert.deepEqual([plan.revoke.map((c) => c.delegate), plan.sign.length, plan.kept.map((k) => k.to)], [[C], 0, [B]]);
  done = await applyAllocation(w.deps, state, plan);
  assert.equal(done.revoked.length, 1);
  assert.equal(done.revoked[0]!.to, C);
  assert.equal(w.signed.length, signedBefore + 1, "one user operation, no delegation");

  // all removed
  state = w.state({ delegations: given(w) });
  plan = await planAllocation(w.deps, state, { total: 0n, delegates: [] });
  assert.deepEqual([plan.revoke.length, plan.sign.length], [1, 0]);
  await applyAllocation(w.deps, state, plan);
  assert.equal(given(w).length, 0);
  // and again: nothing to do, even with no live manager link to read
  const empty = await planAllocation(w.deps, w.state({ active: { kind: "default", manager: { wallet: A, version: 1, address: managerOf("A") } } }), { total: 0n, delegates: [] });
  assert.deepEqual([empty.revoke.length, empty.sign.length], [0, 0]);
});

test("the publisher down or refusing: the signature is kept and published on the next run, never made twice", async () => {
  const w = world({ publisher: "down" });
  const plan = await planAllocation(w.deps, w.state(), ask("1", [B, 100]));
  const done = { revoked: [], unpublishAsked: false, signed: [] };
  await assert.rejects(applyAllocation(w.deps, w.state(), plan, done), (e: unknown) => e instanceof DelegationPublishStopped && e.outcome.kind === "unavailable" && e.planned.to === B);
  assert.equal(done.signed.length, 0);
  assert.equal(w.signed.length, 1);
  const kept = Object.values(loadOwnDelegations(net.chainId, A).delegations).filter((r) => r.state === "signed");
  assert.equal(kept.length, 1);

  w.w.publisher = "refuses";
  const retry = await planAllocation(w.deps, w.state(), ask("1", [B, 100]));
  assert.equal(retry.sign[0]!.pending?.hash, kept[0]!.hash);
  await assert.rejects(applyAllocation(w.deps, w.state(), retry), (e: unknown) => e instanceof DelegationPublishStopped && e.outcome.kind === "refused" && e.outcome.status === 403);

  w.w.publisher = "up";
  const back = await applyAllocation(w.deps, w.state(), await planAllocation(w.deps, w.state(), ask("1", [B, 100])));
  assert.deepEqual(back.signed.map((s) => [s.delegation, s.signedNow]), [[kept[0]!.hash, false]]);
  assert.equal(w.signed.length, 1, "the agent key signed once in all");
  // another cap is another delegation: the kept signature is not reused for it
  const other = await planAllocation(w.deps, w.state({ delegations: given(w) }), ask("2", [B, 100]));
  assert.equal(other.sign[0]!.pending, null);
});

test("refused before anything is signed: own addresses, a bad split, an empty voting account, a loop, a tampered plan", async () => {
  const w = world({ graph: { managerLinks: { [B]: linkB }, delegations: [{ from: B, to: A, delegation: { ...buildDelegation({ config, managerLink: linkB, delegateManager: managerOf("A"), delegateLink: V.managerLinkHashes.A, domainId: col, capPerQuest: 1n }), signature: signedSig } }] } });
  const plan = (a: Allocation, over: Partial<VoiceState> = {}) => planAllocation(w.deps, w.state(over), a);
  for (const { address, what } of await refusedDelegates(A, AGENT)) await rejects(plan(ask("1", [address, 100])), "delegate_refused", new RegExp(what.slice(0, 12).replace(/[()]/g, ".")));
  await rejects(plan(ask("1", [B, 60], [C, 30])), "bad_allocation", /add up to 90 %/);
  await rejects(plan(ask("1", [C, 60], [C, 40])), "bad_allocation", /listed twice/);
  await rejects(plan(ask("0", [C, 100])), "bad_allocation", /total per quest above 0/);
  await rejects(plan(ask("0.000000000000000001", [C, 50], [D, 50])), "bad_allocation", /rounds to 0/);
  // B already delegates to A: A → B would close a loop
  await rejects(plan(ask("1", [B, 100])), "delegation_loop", new RegExp(`${A} → ${B} → ${A}`));
  await rejects(plan(ask("1", [C, 100]), { active: { kind: "default", manager: { wallet: A, version: 1, address: managerOf("A") } } }), "not_onboarded");
  await rejects(plan(ask("1", [C, 100]), { active: { kind: "ambiguous", links: [] } }), "manager_ambiguous");
  const broke = world({ votingBalance: 0n });
  await rejects(planAllocation(broke.deps, broke.state(), ask("1", [C, 100])), "voting_account_empty");

  // a plan altered after it was made does not pass the gate: another delegate, another cap
  const good = await plan(ask("1", [C, 100]));
  const swapped = { ...good, sign: [{ ...good.sign[0]!, unsigned: { ...good.sign[0]!.unsigned, delegate: managerOf("D") } }] };
  await rejects(applyAllocation(w.deps, w.state(), swapped), "delegation_not_allowed");
  const richer = { ...good, sign: [{ ...good.sign[0]!, unsigned: buildDelegation({ config, managerLink: linkA, delegateManager: managerOf("C"), delegateLink: null, domainId: col, capPerQuest: 5n * E18 }) }] };
  await rejects(applyAllocation(w.deps, w.state(), richer), "delegation_not_allowed");
  await rejects(applyAllocation(w.deps, w.state(), { ...good, gate: null }), "delegation_not_allowed");
  assert.equal(w.signed.length, 0);
  assert.equal(w.published.length, 0);
});

test("the relays of carried voices are left alone and named when they no longer match", async () => {
  const w = world();
  await applyAllocation(w.deps, w.state(), await planAllocation(w.deps, w.state(), ask("1", [B, 60], [C, 40])));
  const c = V.saveCases.newShares.input;
  const v = c.voices[0];
  // D's voice, carried by A and already relayed to B and C at 60 / 40
  const voice = { hash: v.hash, owner: v.owner, chain: v.chain, domainId: v.domainId, cap: BigInt(v.cap), from: v.owner, kind: "delegation", leaf: { ...toB, delegate: managerOf("A"), hash: v.hash }, publishedAt: "", expiresAt: null, budget: E18, tripleId: zeroHash } as CarriedVoice;
  const relays = c.relays.map((r: any) => ({ ...r, cap: BigInt(r.cap), relay: { ...toB, hash: r.hash }, tripleId: zeroHash, publishedAt: "" })) as SignedRelay[];
  const state = w.state({ delegations: given(w), voices: [voice], relays });
  const logged = w.log.length;

  const same = await planAllocation(w.deps, state, ask("1", [B, 60], [C, 40]));
  assert.deepEqual(same.relays, []);

  const moved = await planAllocation(w.deps, state, ask("1", [B, 70], [C, 30]));
  const app = V.saveCases.newShares.plan;
  assert.deepEqual(moved.relays.map((r) => r.voice), [v.hash]);
  assert.deepEqual(moved.relays[0]!.wouldRevoke.map((r) => r.relay), app.revokeRelays.map((r: any) => r.hash));
  assert.deepEqual(moved.relays[0]!.wouldSign.map((r) => [r.to, parseEther(r.capPerQuest).toString()]), app.signRelays.map((r: any) => [r.delegate, r.cap]));
  await applyAllocation(w.deps, state, moved);
  // only the member's own delegations moved: no relay was revoked or signed
  const acted = w.log.slice(logged).filter((l) => l.startsWith("revoke"));
  assert.equal(acted.length, 2);
  for (const r of relays) assert.equal(w.disabled.has(r.hash.toLowerCase()), false);

  // all delegates removed: every relay of the voice is named, to be ended with quest-relay --revoke
  const none = await planAllocation(w.deps, w.state({ delegations: given(w), voices: [voice], relays }), { total: 0n, delegates: [] });
  assert.deepEqual(none.relays[0]!.wouldRevoke.map((r) => r.relay), V.saveCases.removeAll.plan.revokeRelays.map((r: any) => r.hash));
  assert.deepEqual(none.relays[0]!.wouldSign, []);
});
