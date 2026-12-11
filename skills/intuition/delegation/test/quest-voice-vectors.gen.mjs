// Regenerates test/quest-voice-vectors.json by running the Quest app's OWN functions on fixed inputs, so that
// test/quest-voice.test.ts can hold the skill's ports to them byte for byte. Read-only; needs bun and a
// checkout of the Quest app (with its dependencies installed):
//
//   QUEST_REPO=/path/to/quest bun test/quest-voice-vectors.gen.mjs > test/quest-voice-vectors.json
//
// Salts of delegations and relays are the app's random ones: hashes change at each run, the test follows them.
import { readFileSync } from "node:fs";
const REPO = process.env.QUEST_REPO;
if (!REPO) throw new Error("set QUEST_REPO to a checkout of the Quest app");
const Q = `${REPO}/packages/core/src/delegation`;
const { deriveDelegationAccount, addSignerCallData, removeSignerCallData } = await import(`${Q}/delegation-account.ts`);
const { deriveVotingAccount } = await import(`${Q}/voting-account.ts`);
const { buildManagerLink, managerLinkHash, delegateLinkOf } = await import(`${Q}/manager-link.ts`);
const { buildDelegation, buildRelay, delegationTerms, expiryOf } = await import(`${Q}/delegations.ts`);
const { delegationTypedData } = await import(`${Q}/signing.ts`);
const { encodeManagerPublication, decodeManagerPublication } = await import(`${Q}/publication.ts`);
const { planRelayChanges, currentShares, sharesByDelegate } = await import(`${Q}/relay-plan.ts`);
const { capOf, sharesOfCaps } = await import(`${Q}/delegate-split.ts`);
const { checkManagerChainShape } = await import(`${Q}/chain-verification.ts`);
const { chainCap } = await import(`${Q}/vote.ts`);
const { userOpHash, buildHandleOpsCall } = await import(`${Q}/user-operation.ts`);
const { disableCalldata } = await import(`${Q}/revocation.ts`);
const { MANAGER_VERSIONS } = await import(`${Q}/manager-attribution.ts`);
const { getDelegationHashOffchain } = await import(`${REPO}/packages/core/node_modules/@metamask/smart-accounts-kit/dist/utils/index.mjs`);
const viem = await import(`${REPO}/packages/core/node_modules/viem/_esm/index.js`);
const manifest = JSON.parse(readFileSync(`${REPO}/packages/core/deployments/13579.json`, "utf8"));

const chainId = 13579;
const config = { chainId, multivault: manifest.multivault, enforcer: manifest.questVoteEnforcer, collectionId: manifest.collectionId, bestOfId: manifest.bestOfId, startsOnId: manifest.startsOnId, endsOnId: manifest.endsOnId };
const A = "0x1111111111111111111111111111111111111111", B = "0x2222222222222222222222222222222222222222", C = "0x3333333333333333333333333333333333333333", D = "0x4444444444444444444444444444444444444444";
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const sig = "0x" + "ab".repeat(65);
const out = { chainId, config, MANAGER_VERSIONS, wallets: { A, B, C, D } };
out.accounts = {};
for (const [k, w] of Object.entries({ A, B, C, D })) {
  out.accounts[k] = { votingAccount: (await deriveVotingAccount(chainId, w)).address, managers: [] };
  for (let v = 1; v <= MANAGER_VERSIONS; v++) out.accounts[k].managers.push((await deriveDelegationAccount(chainId, w, v)).address);
}
const dm = async (w, v = 1) => deriveDelegationAccount(chainId, w, v);
const salt = (n) => viem.toHex(BigInt(n), { size: 32 });
const linkA = { ...(await buildManagerLink({ config, wallet: A, capPerQuest: 10n ** 18n, manager: await dm(A), salt: salt(1) })), signature: sig };
const linkB = { ...(await buildManagerLink({ config, wallet: B, capPerQuest: 5n * 10n ** 18n, manager: await dm(B), salt: salt(2) })), signature: sig };
const linkC = { ...(await buildManagerLink({ config, wallet: C, capPerQuest: 2n * 10n ** 18n, manager: await dm(C), salt: salt(3) })), signature: sig };
out.managerLinks = { A: linkA, B: linkB, C: linkC };
out.managerLinkHashes = { A: managerLinkHash(linkA), B: managerLinkHash(linkB), C: managerLinkHash(linkC) };
const dlB = await delegateLinkOf(config, B, linkB), dlC = await delegateLinkOf(config, C, linkC);
out.delegateLinks = { B: dlB, C: dlC };
// A delegates to B (collection, cap 0.4), with expiry
const delAB = { ...buildDelegation({ config, managerLink: linkA, delegateManager: (await dm(B)).address, delegateLink: dlB.delegateLink, domainId: config.collectionId, capPerQuest: 4n * 10n ** 17n, expiresAt: 2_000_000_000n }), signature: sig };
// B delegates to C and D (own)
const delBC = { ...buildDelegation({ config, managerLink: linkB, delegateManager: (await dm(C)).address, delegateLink: dlC.delegateLink, domainId: config.collectionId, capPerQuest: 3n * 10n ** 18n }), signature: sig };
const delBD = { ...buildDelegation({ config, managerLink: linkB, delegateManager: (await dm(D)).address, delegateLink: null, domainId: config.collectionId, capPerQuest: 1n * 10n ** 18n }), signature: sig };
out.delegations = { AB: delAB, BC: delBC, BD: delBD };
out.delegationHashes = { AB: getDelegationHashOffchain(delAB), BC: getDelegationHashOffchain(delBC), BD: getDelegationHashOffchain(delBD) };
out.terms = { AB: delegationTerms(delAB, config), BC: delegationTerms(delBC, config), linkA: delegationTerms(linkA, config) };
out.expiry = { AB: expiryOf(delAB), BC: expiryOf(delBC) };
// relays of A's voice from B to C (linked) and D (not onboarded), narrowed cap, one with expiry
const relC = buildRelay({ config, parent: delAB, carrierManager: (await dm(B)).address, nextManager: (await dm(C)).address, delegateLink: dlC.delegateLink, domainId: config.collectionId, capPerQuest: 3n * 10n ** 17n });
const relD = buildRelay({ config, parent: delAB, carrierManager: (await dm(B)).address, nextManager: (await dm(D)).address, delegateLink: null, capPerQuest: 10n ** 17n, expiresAt: 1_900_000_000n });
const relDefault = buildRelay({ config, parent: delAB, carrierManager: (await dm(B)).address, nextManager: (await dm(C)).address, delegateLink: dlC.delegateLink });
out.relays = { C: relC, D: relD, default: relDefault };
out.relayHashes = { C: getDelegationHashOffchain(relC), D: getDelegationHashOffchain(relD), default: getDelegationHashOffchain(relDefault) };
out.relayDigests = { C: viem.hashTypedData(delegationTypedData(relC, chainId)), D: viem.hashTypedData(delegationTypedData(relD, chainId)) };
const errors = {};
const tryIt = (k, f) => { try { f(); errors[k] = "no error"; } catch (e) { errors[k] = e.message; } };
const base = { config, parent: delAB, carrierManager: out.accounts.B.managers[0], nextManager: out.accounts.C.managers[0], delegateLink: null };
tryIt("notCarrier", () => buildRelay({ ...base, carrierManager: out.accounts.C.managers[0] }));
tryIt("backToOwnerWallet", () => buildRelay({ ...base, nextManager: A }));
tryIt("backToCarrier", () => buildRelay({ ...base, nextManager: out.accounts.B.managers[0] }));
tryIt("capAbove", () => buildRelay({ ...base, capPerQuest: 5n * 10n ** 17n }));
tryIt("capZero", () => buildRelay({ ...base, capPerQuest: 0n }));
tryIt("managerLinkAsParent", () => buildRelay({ ...base, parent: linkB }));
tryIt("zeroDelegate", () => buildRelay({ ...base, nextManager: viem.zeroAddress }));
tryIt("anyDelegate", () => buildRelay({ ...base, nextManager: "0x0000000000000000000000000000000000000a11" }));
tryIt("widenDomain", () => buildRelay({ ...base, parent: { ...delAB, caveats: buildDelegation({ config, managerLink: linkA, delegateManager: out.accounts.B.managers[0], delegateLink: null, domainId: config.bestOfId, capPerQuest: 4n * 10n ** 17n }).caveats }, domainId: config.collectionId }));
out.relayErrors = errors;
// publication
const signedRelC = { ...relC, signature: sig, hash: getDelegationHashOffchain(relC) };
out.publication = { input: { chainId, kind: "relay", from: B, to: C, delegation: signedRelC }, thing: encodeManagerPublication({ chainId, kind: "relay", from: B, to: C, delegation: signedRelC }) };
out.publicationDecoded = decodeManagerPublication(out.publication.thing.description);
out.publicationDelegation = { thing: encodeManagerPublication({ chainId, kind: "delegation", from: A, to: B, delegation: { ...delAB, hash: out.delegationHashes.AB } }) };
out.publicationLink = { thing: encodeManagerPublication({ chainId, kind: "manager-link", from: A, to: A, delegation: { ...linkA, hash: out.managerLinkHashes.A } }) };
// chain shape and cap
const chainABC = [signedRelC, delAB, linkA];
out.chainShape = { relayToC: checkManagerChainShape(chainABC, { redeemer: out.accounts.C.managers[0], config }), delegation: checkManagerChainShape([delAB, linkA], { redeemer: out.accounts.B.managers[0], config }), wrongRedeemer: checkManagerChainShape([delAB, linkA], { redeemer: out.accounts.C.managers[0], config }) };
out.chainCap = { relayToC: chainCap(chainABC, config), delegation: chainCap([delAB, linkA], config) };
// shares and plans
out.capOf = [[10n ** 18n, 70], [10n ** 18n, 33.33], [4n * 10n ** 17n, 75], [4n * 10n ** 17n, 25], [3n, 33.33], [1n, 50]].map(([t, p]) => ({ total: t, percent: p, cap: capOf(t, p) }));
out.sharesOfCaps = [[3n * 10n ** 18n, 10n ** 18n], [1n, 1n, 1n], [10n ** 18n], [0n, 0n]].map((caps) => ({ caps, shares: sharesOfCaps(caps) }));
out.currentShares = currentShares([{ delegate: C, cap: 3n * 10n ** 18n }, { delegate: D, cap: 10n ** 18n }]);
out.currentSharesTwoDomains = currentShares([{ delegate: C, cap: 10n ** 18n }, { delegate: D, cap: 10n ** 18n }, { delegate: C, cap: 2n * 10n ** 18n }]);
const voice = { hash: out.delegationHashes.AB, owner: A, chain: [A, B], domainId: config.collectionId, cap: 4n * 10n ** 17n };
const shares = out.currentShares;
out.plans = {
  fresh: planRelayChanges({ voices: [voice], shares, live: [] }),
  kept: planRelayChanges({ voices: [voice], shares, live: [{ hash: "0x" + "01".repeat(32), parent: voice.hash, delegate: C, domainId: voice.domainId, cap: 3n * 10n ** 17n }] }),
  changed: planRelayChanges({ voices: [voice], shares, live: [{ hash: "0x" + "01".repeat(32), parent: voice.hash, delegate: C, domainId: voice.domainId, cap: 4n * 10n ** 17n }] }),
  loop: planRelayChanges({ voices: [{ ...voice, chain: [A, D, B] }], shares, live: [] }),
  loopOwner: planRelayChanges({ voices: [{ ...voice, owner: C }], shares, live: [] }),
  zeroCap: planRelayChanges({ voices: [{ ...voice, cap: 1n }], shares, live: [] }),
  noShares: planRelayChanges({ voices: [voice], shares: [], live: [] }),
};
out.callData = { addSignerB: addSignerCallData(B), removeSignerB: removeSignerCallData(B), disableRelC: disableCalldata(signedRelC) };
const op = { sender: out.accounts.B.managers[0], nonce: 7n, initCode: "0x", callData: "0x1234", accountGasLimits: viem.toHex((300000n << 128n) | 300000n, { size: 32 }), preVerificationGas: 60000n, gasFees: viem.toHex(0n, { size: 32 }), paymasterAndData: "0x", signature: sig };
out.userOp = { op, hash: userOpHash(chainId, op), handleOps: buildHandleOpsCall(op, B) };
console.log(JSON.stringify(out, big, 2));
