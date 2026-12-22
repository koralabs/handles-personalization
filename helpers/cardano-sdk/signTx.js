import { Buffer } from "node:buffer";

import cbor from "cbor";
import { encodeCbor } from "../encodeCbor.js";

import { mergeVkeysIntoTxCbor } from "./cborSplice.js";
import { Serialization } from "./index.js";

// Sign an unsigned Conway tx CBOR with a derived policy-wallet private key
// and return the signed tx CBOR. Splices the vkey witness into the existing
// witness_set via cborSplice so any pre-existing scripts/redeemers/datums
// are preserved byte-for-byte.
//
// `wallet` is the result of `getPolicyWallet({ ... })`:
//   { privateKey, publicKey, publicKeyHash, address }
//
// privateKey must be a @stricahq/bip32ed25519 PrivateKey (has `.sign(buf)`).
// publicKey must be a 32-byte Buffer.
export const signTxWithWallet = (unsignedTxCborHex, wallet) =>
  signTxWithWallets(unsignedTxCborHex, [wallet]);

// The splice replaces existing vkeys, so all signers must sign together.
export const signTxWithWallets = (unsignedTxCborHex, wallets) => {
  const stripped = unsignedTxCborHex.startsWith("0x")
    ? unsignedTxCborHex.slice(2)
    : unsignedTxCborHex;
  const tx = Serialization.Transaction.fromCbor(stripped);
  const body = tx.body();
  const bodyHash = Buffer.from(body.hash(), "hex");

  const vkeys = wallets.map((wallet) => {
    const signatureBytes = wallet.privateKey.sign(bodyHash);
    if (!signatureBytes || signatureBytes.length !== 64) {
      throw new Error(
        `signTxWithWallet: expected 64-byte Ed25519 signature, got ${signatureBytes?.length}`
      );
    }
    return [Buffer.from(wallet.publicKey), Buffer.from(signatureBytes)];
  });

  // CBOR-encode a vkey-only witness_set with one entry per wallet.
  const sigOnlyWitnessSet = encodeCbor(new Map([[0, vkeys]]));

  return mergeVkeysIntoTxCbor(stripped, sigOnlyWitnessSet.toString("hex"));
};
