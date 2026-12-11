/**
 * Offline Quest fixtures shared by the unit tests: a user key, a ceiling, links signed the way the Quest
 * app signs them, link codes, a stored ceiling record, and a stand-in for the chain reads of `import-link`.
 */
import { pad, parseEther, recoverAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, serializeSignature, sign } from "viem/accounts";
import { delegationDigest, delegationHash, permissionContext, toJson, type Caveat, type Delegation } from "../src/core/delegation.js";
import { FRAMEWORK, NETWORKS } from "../src/core/networks.js";
import { agentDelegationAccount, encodeLinkCode, toCodeDelegation } from "../src/core/quest.js";
import { CREATE_METHODS, POSITION_METHODS, buildCeiling } from "../src/core/scopes.js";
import type { CeilingRecord } from "../src/core/store.js";

export const USER_KEY = ("0x" + "11".repeat(32)) as Hex;
export const USER = privateKeyToAccount(USER_KEY).address;
export const AGENT = "0x2222222222222222222222222222222222222222" as Address;
export const OTHER = "0x3333333333333333333333333333333333333333" as Address;
export const MV = NETWORKS.testnet.multiVault;
export const NOW = 1_800_000_000;
export const E = FRAMEWORK.enforcers;

export const mkCeiling = async (scope: "positions" | "create" = "positions"): Promise<Delegation> => {
  const account = (await agentDelegationAccount(USER)).address;
  const { caveats } = buildCeiling(scope, { account: USER, multiVault: MV, capWei: parseEther("5"), expiresAt: NOW + 365 * 86400, agent: AGENT, now: NOW });
  return { delegate: account, delegator: USER, authority: FRAMEWORK.rootAuthority, caveats, salt: 2n ** 200n + 5n, signature: ("0x" + "ab".repeat(65)) as Hex };
};

export const mkLink = async (ceiling: Delegation, caveats: Caveat[], over: Partial<Delegation> = {}, key: Hex = USER_KEY): Promise<Delegation> => {
  const d: Delegation = { delegate: AGENT, delegator: ceiling.delegate, authority: delegationHash(ceiling), caveats, salt: 99n, signature: "0x", ...over };
  // What the Quest app does: the wallet's 65-byte ECDSA over the DelegationManager EIP-712 digest.
  d.signature = serializeSignature(await sign({ hash: delegationDigest(d, 13579), privateKey: key }));
  return d;
};

export const linkCode = (links: Delegation[], over: Record<string, unknown> = {}) =>
  encodeLinkCode({ chainId: 13579, wallet: USER, agent: AGENT, account: links[0]!.delegator, links: links.map(toCodeDelegation), ...over } as any);

/** The record `sign-eoa --via-account` stores for a ceiling. */
export const ceilingRecord = (d: Delegation, scope: "positions" | "create"): CeilingRecord => ({
  version: 1,
  kind: "ceiling",
  path: "b3",
  scope,
  chainId: 13579,
  account: USER,
  delegator: USER,
  delegate: d.delegate,
  agent: AGENT,
  delegationManager: FRAMEWORK.delegationManager,
  delegationHash: delegationHash(d),
  permissionContext: permissionContext([d]),
  summary: { scope, target: MV, methods: scope === "positions" ? POSITION_METHODS : CREATE_METHODS, pinned: null, capWei: parseEther("5").toString(), expiresAt: NOW + 365 * 86400 } as CeilingRecord["summary"],
  delegation: toJson(d),
  createdAt: "2026-01-01T00:00:00.000Z",
});

/**
 * Stand-in for the chain during `importLinkCode`: the agent delegation account is a Hybrid DeleGator owned
 * by `owner` alone (unless `deployed: false`), it accepts exactly the signatures of `owner`'s key
 * (ERC-1271, checked for real with ECDSA recovery), the DelegationManager hashes like the local code, and
 * `disabled` lists revoked delegation hashes. Block time is NOW.
 */
export function fakeChain(o: { deployed?: boolean; owner?: Address; disabled?: string[] } = {}): PublicClient {
  const owner = o.owner ?? USER;
  const disabled = new Set((o.disabled ?? []).map((h) => h.toLowerCase()));
  return {
    getCode: async () => (o.deployed === false ? undefined : "0x6080604052"),
    getStorageAt: async () => pad(FRAMEWORK.hybridDeleGatorImpl, { size: 32 }),
    getBlock: async () => ({ timestamp: BigInt(NOW) }),
    readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      switch (functionName) {
        case "owner":
          return owner;
        case "getKeyIdHashesCount":
          return 0n;
        case "disabledDelegations":
          return disabled.has(String(args![0]).toLowerCase());
        case "getDelegationHash":
          return delegationHash(args![0] as Delegation);
        case "isValidSignature": {
          const signer = await recoverAddress({ hash: args![0] as Hex, signature: args![1] as Hex }).catch(() => null);
          return signer?.toLowerCase() === owner.toLowerCase() ? "0x1626ba7e" : "0xffffffff";
        }
        default:
          throw new Error(`fakeChain: unexpected read ${functionName}`);
      }
    },
  } as unknown as PublicClient;
}
