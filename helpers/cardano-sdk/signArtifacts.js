// Offline signing of unsigned transaction artifacts produced by
// scripts/buildNamespaceCutover.js (manifest chain) and the observer
// registration builder. Nothing here submits a transaction.
//
// Wallets are injected ({ privateKey, publicKey, address }, e.g. from
// getPolicyWallet); this module never reads keys or the environment.

import { chainAuth, chainBase } from "./chainApi.js";
import { Buffer } from "node:buffer";

import cbor from "cbor";

import { createRateLimitedFetch, RateLimitError } from "../rateLimitedFetch.js";
import { Serialization } from "./index.js";
import { signTxWithWallets } from "./signTx.js";

export const NETWORKS = ["preview", "preprod", "mainnet"];
const TX_ID = /^[0-9a-f]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export const assertNetwork = (network) => {
  if (!NETWORKS.includes(network)) {
    throw new Error(`network must be one of ${NETWORKS.join(", ")}`);
  }
};

export const txIdOf = (cborHex) =>
  Serialization.Transaction.fromCbor(cborHex).toCore().id;

export const vkeyWitnesses = (signedHex) => {
  const raw = cbor.decodeFirstSync(Buffer.from(signedHex, "hex"));
  const vkeys = raw[1]?.get?.(0);
  if (vkeys instanceof Set) return [...vkeys];
  return Array.isArray(vkeys) ? vkeys : [];
};

// Sign with every wallet at once and verify the result: tx id unchanged,
// exactly one vkey witness per wallet, each from one of the wallets.
export const signAndVerify = (unsignedHex, wallets, label) => {
  const expectedKeys = new Set(wallets.map((w) => Buffer.from(w.publicKey).toString("hex")));
  if (expectedKeys.size !== wallets.length) throw new Error(`${label}: signing wallets must be distinct`);
  const txId = txIdOf(unsignedHex);
  const signed = signTxWithWallets(unsignedHex, wallets);
  if (txIdOf(signed) !== txId) throw new Error(`${label}: signing changed tx ID`);
  const witnesses = vkeyWitnesses(signed);
  if (witnesses.length !== wallets.length) {
    throw new Error(`${label}: expected ${wallets.length} vkey witness(es), got ${witnesses.length}`);
  }
  const actualKeys = new Set(witnesses.map(([vkey]) => Buffer.from(vkey).toString("hex")));
  if (actualKeys.size !== expectedKeys.size || [...expectedKeys].some((k) => !actualKeys.has(k))) {
    throw new Error(`${label}: vkey witnesses do not match the signing wallets`);
  }
  return { txId, signed };
};

// Validates the manifest shape and returns the entries to sign, in order.
export const selectManifestEntries = (manifest, { network, fromOrder = 0 }) => {
  if (!Number.isInteger(fromOrder) || fromOrder < 0) {
    throw new Error("fromOrder must be a nonnegative integer");
  }
  if (!manifest || !Array.isArray(manifest.transactions)) {
    throw new Error("manifest: transactions array is required");
  }
  if (manifest.network !== undefined && manifest.network !== network) {
    throw new Error(`manifest: network is ${manifest.network}, expected ${network}`);
  }
  let previousOrder = -Infinity;
  for (const entry of manifest.transactions) {
    if (!Number.isInteger(entry?.order) || entry.order <= previousOrder) {
      throw new Error("manifest: transaction orders must be unique ascending integers");
    }
    if (typeof entry.txId !== "string" || !TX_ID.test(entry.txId)) {
      throw new Error(`manifest: order ${entry.order} has an invalid txId`);
    }
    if (typeof entry.name !== "string" || !SAFE_NAME.test(entry.name)) {
      throw new Error(`manifest: order ${entry.order} has an invalid name`);
    }
    previousOrder = entry.order;
  }
  const entries = manifest.transactions.filter(({ order }) => order >= fromOrder);
  if (!entries.length) throw new Error(`manifest: no transactions with order >= ${fromOrder}`);
  return entries;
};

export const artifactBase = (entry) => `${String(entry.order).padStart(2, "0")}-${entry.name}`;

// Signs a manifest chain with one wallet. Every input must belong to
// `wallet.address`. Inputs that spend an earlier tx of this chain are
// resolved from that tx's unsigned outputs in memory (it is not on chain
// yet); only other inputs go to `lookupInputAddress(txId, index)`.
//
// `readUnsigned(entry)` returns the unsigned CBOR hex for a manifest entry.
// Returns [{ entry, txId, signed }] in manifest order.
export const signReferenceChain = async ({
  manifest,
  network,
  fromOrder = 0,
  readUnsigned,
  wallet,
  lookupInputAddress,
}) => {
  assertNetwork(network);
  const entries = selectManifestEntries(manifest, { network, fromOrder });
  const builtById = new Map();
  const results = [];
  for (const entry of entries) {
    const unsigned = String(readUnsigned(entry)).trim();
    const tx = Serialization.Transaction.fromCbor(unsigned).toCore();
    if (tx.id !== entry.txId) throw new Error(`${entry.order}: unsigned tx ID does not match manifest`);
    for (const input of tx.body.inputs) {
      const parent = builtById.get(input.txId);
      const address = parent
        ? parent.body.outputs[input.index]?.address
        : await lookupInputAddress(input.txId, input.index);
      if (address !== wallet.address) {
        throw new Error(`${entry.order}: input ${input.txId}#${input.index} is not controlled by the signing wallet`);
      }
    }
    const { signed } = signAndVerify(unsigned, [wallet], String(entry.order));
    builtById.set(tx.id, tx);
    results.push({ entry, txId: tx.id, signed });
  }
  return results;
};

// Signs the observer-registration tx with every wallet (two derivations in
// the cutover: 1 funds, 3 provides collateral).
export const signObserverRegistration = ({ unsignedHex, wallets, expectedWitnesses = 2 }) => {
  if (wallets.length !== expectedWitnesses) {
    throw new Error(`observer registration needs ${expectedWitnesses} signing wallets, got ${wallets.length}`);
  }
  return signAndVerify(String(unsignedHex).trim(), wallets, "observer registration");
};

// Blockfrost input-address lookup through the shared rate-limit gate. Errors
// carry only the tx ref, HTTP status and a non-secret error code, never the
// project id or request details (fetch exceptions can echo both).
const safeCode = (error) => {
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
};

export const blockfrostInputAddressLookup = ({ network, apiKey, fetchFn = fetch, now, sleep, maxWaitMs, state }) => {
  assertNetwork(network);
  if (!apiKey) throw new Error("Blockfrost project id is required for inputs outside the chain");
  const limited = createRateLimitedFetch({
    key: `blockfrost-${network}`,
    label: `Blockfrost ${network}`,
    fetchFn,
    now,
    sleep,
    maxWaitMs,
    state,
  });
  return async (txId, index) => {
    const ref = `${txId}#${index}`;
    let response;
    let body;
    try {
      response = await limited(`${chainBase(network)}/txs/${txId}/utxos`, {
        headers: { ...chainAuth(apiKey), "User-Agent": "kora-namespace-cutover/1.0" },
      });
      if (response.ok) body = await response.json();
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      throw new Error(`${ref}: Blockfrost ${network} request failed${safeCode(error)}`);
    }
    if (!response.ok) throw new Error(`${ref}: Blockfrost HTTP ${response.status}`);
    return (body.outputs || []).find(({ output_index }) => output_index === index)?.address;
  };
};
