import { defineChain, type Address, type Chain } from "viem";

/**
 * Intuition networks. Kept in sync with `reference/network-config.md`.
 * Default is mainnet: the skill asks the user on first use, and `--chain testnet`
 * is how a user opts into trying the flow on testnet first.
 */
export type NetworkName = "mainnet" | "testnet";

export type Network = {
  name: NetworkName;
  chainId: number;
  caip2: string;
  rpc: string;
  explorer: string;
  /** Read-only GraphQL endpoint of the indexer (reference/network-config.md). */
  graphql: string;
  multiVault: Address;
  chain: Chain;
};

const make = (
  name: NetworkName,
  chainId: number,
  rpc: string,
  explorer: string,
  graphql: string,
  multiVault: Address,
  label: string,
  symbol: string,
): Network => ({
  name,
  chainId,
  caip2: `eip155:${chainId}`,
  rpc,
  explorer,
  graphql,
  multiVault,
  chain: defineChain({
    id: chainId,
    name: label,
    nativeCurrency: { name: symbol, symbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    blockExplorers: { default: { name: `${label} Explorer`, url: explorer } },
  }),
});

export const NETWORKS: Record<NetworkName, Network> = {
  mainnet: make(
    "mainnet",
    1155,
    "https://rpc.intuition.systems/http",
    "https://explorer.intuition.systems",
    "https://mainnet.intuition.sh/v1/graphql",
    "0x6E35cF57A41fA15eA0EaE9C33e751b01A784Fe7e",
    "Intuition",
    "TRUST",
  ),
  testnet: make(
    "testnet",
    13579,
    "https://testnet.rpc.intuition.systems/http",
    "https://testnet.explorer.intuition.systems",
    "https://testnet.intuition.sh/v1/graphql",
    "0x2Ece8D4dEdcB9918A398528f3fa4688b1d2CAB91",
    "Intuition Testnet",
    "tTRUST",
  ),
};

/**
 * MetaMask Delegation Framework v1.3.0. Same CREATE2 addresses on 1155 and 13579
 * (source: @metamask/delegation-deployments 2.1.0, DEPLOYMENTS_1_3_0; bytecode
 * verified on both chains). `0xA9BC…` (sometimes quoted for NativeTokenTransferAmount)
 * has no code on Intuition — never use it.
 */
export const FRAMEWORK = {
  delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address,
  entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as Address,
  simpleFactory: "0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c" as Address,
  hybridDeleGatorImpl: "0x48dBe696A4D990079e039489bA2053B36E8FFEC4" as Address,
  /** Implementation of the Quest delegation account (a MultiSigDeleGator, threshold 1). */
  multiSigDeleGatorImpl: "0x56a9EdB16a0105eb5a4C54f4C062e2868844f3A7" as Address,
  eip7702StatelessDeleGatorImpl: "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B" as Address,
  rootAuthority: "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as `0x${string}`,
  enforcers: {
    allowedTargets: "0x7F20f61b1f09b08D970938F6fa563634d65c4EeB" as Address,
    allowedMethods: "0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5" as Address,
    allowedCalldata: "0xc2b0d624c1c4319760C96503BA27C347F3260f55" as Address,
    exactCalldata: "0x99F2e9bF15ce5eC84685604836F71aB835DBBdED" as Address,
    valueLte: "0x92Bf12322527cAA612fd31a0e810472BBB106A8F" as Address,
    timestamp: "0x1046bb45C8d673d4ea75321280DB34899413c069" as Address,
    limitedCalls: "0x04658B29F6b82ed55274221a06Fc97D318E25416" as Address,
    nativeTokenTransferAmount: "0xF71af580b9c3078fbc2BBF16FbB8EEd82b330320" as Address,
    nativeTokenPeriodTransfer: "0x9BC0FAf4Aca5AE429F4c06aEEaC517520CB16BD9" as Address,
    redeemer: "0xE144b0b2618071B4E56f746313528a669c7E65c5" as Address,
  },
} as const;

/** Works in Node and in the browser bundle (no `process` there). */
const env = (k: string): string | undefined =>
  typeof process !== "undefined" && process.env ? process.env[k] : undefined;

export function resolveNetwork(name: string | undefined): Network {
  const n = (name ?? env("INTUITION_CHAIN") ?? "mainnet").toLowerCase();
  if (n === "mainnet" || n === "1155") return NETWORKS.mainnet;
  if (n === "testnet" || n === "13579") return NETWORKS.testnet;
  throw new Error(`unknown chain "${name}" — use mainnet or testnet`);
}

/** RPC override, e.g. an anvil fork in tests: INTUITION_RPC_URL=http://127.0.0.1:8545 */
export function rpcUrl(net: Network): string {
  return env("INTUITION_RPC_URL") || net.rpc;
}

/** GraphQL override, e.g. a stand-in indexer in tests: INTUITION_GRAPHQL_URL=http://127.0.0.1:9000/graphql */
export function graphqlUrl(net: Network): string {
  return env("INTUITION_GRAPHQL_URL") || net.graphql;
}
