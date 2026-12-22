#!/usr/bin/env node
//
// Deploy the V3 contract ref-scripts (persdsg + perslfc + persprx + perspz)
// on chain. Runs after scripts/reserveContractHandles.js has minted the
// deployment SubHandles (persdsg1@handlecontract, perslfc1@handlecontract,
// persprx1@handlecontract, perspz1@handlecontract) to derivation 12.
//
// IMPORTANT: persdsg must deploy BEFORE perspz — perspz hardcodes persdsg's
// hash via `persdsg_hash` in aiken/lib/personalization/update.ak. The
// CONTRACTS array below is alpha-ordered which (luckily) matches the
// required deploy order. If you reorder, keep persdsg first.
//
// This script:
//
//   1. Verifies both deployment SubHandles exist on chain.
//   2. Compiles + loads the per-validator CBOR from plutus.json (via
//      deploymentTx.loadPersonalizationProgramCbor).
//   3. Builds, signs, and submits one ref-script deployment tx per contract:
//        - consumes the deployment SubHandle UTxO at derivation 12
//        - re-outputs it back to derivation 12 with the ref-script attached
//        - extra UTxOs from the deployer wallet cover fee + min-coin
//   4. Waits for each tx to confirm before submitting the next, so the
//      second tx's UTxO selection sees a settled chain state.
//
// Both deploy txs require POLICY_KEY (derivation 12) signature only —
// no multisig.
//
// Usage:
//   node scripts/deployContractRefScripts.js --network preview \
//        [--policy-key <bech32 xprv>]    (or POLICY_KEY env)
//        [--blockfrost-api-key <key>]    (or BLOCKFROST_API_KEY env)
//        [--dry-run]                     (build + log; do not sign or submit)
//
// On success, prints the refScriptUtxo for each contract — exactly what the
// BFF needs to populate its V3 ref-script lookup, and what
// scripts/addV3HashesToValidContracts.js depends on (the hashes are already
// in valid_contracts once that tx is signed + submitted).

import { chainAuth, chainBase } from "../helpers/cardano-sdk/chainApi.js";
import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";

import { buildReferenceScriptDeploymentTx } from "../deploymentTx.js";
import { getPolicyWallet } from "../helpers/cardano-sdk/policyKeyWallet.js";
import { signTxWithWallet } from "../helpers/cardano-sdk/signTx.js";
import { submitTx } from "../helpers/cardano-sdk/submitTx.js";
import { fetchBlockfrostUtxos } from "../helpers/cardano-sdk/blockfrostUtxo.js";
import { Serialization } from "../helpers/cardano-sdk/index.js";
import { getAikenArtifactPaths } from "../compileHelpers.js";
import sodium from "libsodium-wrappers-sumo";

const ALLOWED_NETWORKS = ["preview", "preprod", "mainnet"];

// Canonical slugs per adahandle-deployments/docs/contract-deployment-pipeline.md
// — shape `<app><role>[<extra>]`, ≤10 chars, no separators:
//   persprx -> proxy
//   perspz  -> Personalize-variant logic
//   perslfc -> lifecycle-variant logic (Migrate/Revoke/Update/ReturnToSender)
//   persdsg -> designer-settings observer (delegated from perspz; see
//              persdsg.ak header for the split rationale). MUST deploy
//              before perspz, since perspz hardcodes persdsg's hash via
//              `persdsg_hash` in update.ak — if persdsg's hash changes,
//              update that const and rebuild perspz.
const CONTRACTS = [
  { slug: "persdsg", handle: "persdsg1@handlecontract" },
  { slug: "perspz", handle: "perspz1@handlecontract" },
  { slug: "perslfc", handle: "perslfc1@handlecontract" },
  { slug: "persprx", handle: "persprx1@handlecontract" },
];

const handlesApiBaseUrlForNetwork = (network) => {
  if (network === "preview") return "https://preview.api.handle.me";
  if (network === "preprod") return "https://preprod.api.handle.me";
  return "https://api.handle.me";
};

const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (!t.startsWith("--")) continue;
    if (t === "--dry-run") {
      args["dry-run"] = "true";
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`missing value for ${t}`);
    }
    args[t.slice(2)] = next;
    i += 1;
  }
  return args;
};

const loadEnvFromFile = (path) => {
  try {
    const raw = readFileSync(path, "utf8");
    const env = {};
    for (const line of raw.split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
    return env;
  } catch {
    return {};
  }
};

const HANDLE_POLICY_ID = "f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a";
const PREFIX_222 = "000de140";

// Check Blockfrost directly for the LBL_222 token. api.handle.me's indexer
// can lag the chain by several minutes after a fresh mint; the chain itself
// is the source of truth.
const verifyHandleOnChain = async (handle, network, blockfrostApiKey) => {
  const handleHex = Buffer.from(handle, "utf8").toString("hex");
  const assetUnit = `${HANDLE_POLICY_ID}${PREFIX_222}${handleHex}`;
  const url = `${chainBase(network)}/assets/${assetUnit}`;
  const r = await fetch(url, { headers: { ...chainAuth(blockfrostApiKey) } });
  if (!r.ok) return false;
  const j = await r.json();
  return Number(j.quantity ?? 0) > 0;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Read the freshly-compiled CBOR for `contractSlug` from
// ./contract/aiken.<slug>.compiled.cbor (alongside the rest of the
// compileAiken artifacts). PlutusV3 ref-script hash is
// blake2b-224(0x03 || compiledCode_outer); this matches what
// addV3HashesToValidContracts.js publishes to pz_settings.valid_contracts.
const computeExpectedRefScriptHash = async (contractSlug) => {
  await sodium.ready;
  const artifactPath = getAikenArtifactPaths().perValidator(contractSlug).compiledCbor;
  const compiledCborHex = readFileSync(artifactPath, "utf8").trim();
  const tagged = Buffer.concat([Buffer.from([0x03]), Buffer.from(compiledCborHex, "hex")]);
  return Buffer.from(sodium.crypto_generichash(28, tagged)).toString("hex");
};

const waitForTxConfirmation = async (network, blockfrostApiKey, txId, timeoutMs = 180_000) => {
  const url = `${chainBase(network)}/txs/${txId}`;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await fetch(url, { headers: { ...chainAuth(blockfrostApiKey) } });
    if (r.ok) return true;
    await sleep(5000);
  }
  return false;
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  const network = (args.network || "").trim().toLowerCase();
  if (!ALLOWED_NETWORKS.includes(network)) {
    throw new Error(`usage: --network <${ALLOWED_NETWORKS.join("|")}>`);
  }
  const minting = loadEnvFromFile("/home/jesse/src/koralabs/minting.handle.me/.env");
  const policyKeyBech32 =
    (args["policy-key"] || minting.POLICY_KEY || process.env.POLICY_KEY || "").trim();
  const blockfrostApiKey =
    (args["blockfrost-api-key"] || minting.BLOCKFROST_API_KEY || process.env.BLOCKFROST_API_KEY || process.env.DEMETER_BLOCKFROST_API_KEY || "").trim();
  const dryRun = args["dry-run"] === "true";

  if (!policyKeyBech32) throw new Error("POLICY_KEY is required");
  if (!blockfrostApiKey) throw new Error("BLOCKFROST_API_KEY is required");

  // 1. Verify both deployment SubHandles are minted (Blockfrost — chain truth,
  // not api.handle.me indexer which can lag)
  console.log("Pre-flight: verifying deployment SubHandles are on chain (via Blockfrost)...");
  for (const c of CONTRACTS) {
    const ok = await verifyHandleOnChain(c.handle, network, blockfrostApiKey);
    if (!ok) {
      throw new Error(
        `${c.handle} is NOT on chain yet. Run scripts/reserveContractHandles.js first ` +
          `and wait for the engine to submit + confirm the mint tx.`
      );
    }
    console.log(`  ✓ ${c.handle}`);
  }

  // 2. Get deployer wallet
  const wallet = getPolicyWallet({ policyKeyBech32, derivation: 12, network });
  console.log(`Deployer wallet (d12): ${wallet.address}`);

  if (dryRun) console.log("DRY RUN — will build txs but not sign/submit.");

  // 3. Deploy each contract sequentially
  const deployed = [];
  for (const c of CONTRACTS) {
    console.log(`\n=== Deploying ${c.slug} (${c.handle}) ===`);

    // Fetch deployer UTxOs (after each successful deploy, this picks up the
    // new ref-script UTxO from the previous tx as the next deployer state).
    const utxos = await fetchBlockfrostUtxos(wallet.address, blockfrostApiKey, network, fetch);
    console.log(`  deployer UTxOs: ${utxos.length}`);

    // Curate the UTxO set we hand the selector. cardano-sdk's
    // RoundRobinRandomImprove caps inputs at ~3 and the deployer wallet has
    // many tiny anchor-payment UTxOs + several non-deployment-handle tokens
    // (@handlecontract, kora@handle_prices, etc.); passing the full set
    // triggers "Maximum Input Count Exceeded". Keep only the SubHandle being
    // deployed plus the single largest clean UTxO. buildReferenceScriptDeploymentTx
    // preSelects the SubHandle UTxO and uses the remaining for fee/min-coin.
    const handleHex = Buffer.from(c.handle, "utf8").toString("hex");
    const subhandleAssetUnit = `${HANDLE_POLICY_ID}${PREFIX_222}${handleHex}`;
    const subHandleUtxo = utxos.find((u) =>
      [...(u[1].value.assets?.entries() ?? [])].some(([assetId]) => assetId === subhandleAssetUnit)
    );
    if (!subHandleUtxo) {
      throw new Error(`deployer wallet does not hold ${c.handle} UTxO (asset ${subhandleAssetUnit})`);
    }
    // If this SubHandle UTxO already carries a reference script, decide
    // whether to skip (already-current) or redeploy (stale, hash mismatch).
    // The latter happens when the contract's compiled CBOR changed since the
    // last deploy — e85a5fe was such a moment (perspz lost ~6.8 KB when
    // designer_settings was extracted; perslfc + persprx changed too from
    // shared-code DCE).
    let inputRefScriptBytes = 0;
    if (subHandleUtxo[1].referenceScriptHash) {
      const expectedHash = await computeExpectedRefScriptHash(c.slug);
      const onChainHash = subHandleUtxo[1].referenceScriptHash;
      const utxoId = `${subHandleUtxo[0].txId}#${subHandleUtxo[0].index}`;
      if (onChainHash === expectedHash) {
        console.log(`  ✓ already deployed (${utxoId} carries current ref script ${onChainHash}). Skipping.`);
        deployed.push({ ...c, txId: subHandleUtxo[0].txId, refScriptUtxo: utxoId, status: "already_deployed" });
        continue;
      }
      // Fetch the on-chain ref script's bytes from Blockfrost so we can size
      // Conway's input-ref-script fee correctly. cardano-sdk 0.46.12 doesn't
      // include input ref-scripts in its fee estimate; we pad explicitly via
      // buildReferenceScriptDeploymentTx({ inputRefScriptBytes }).
      const sizeUrl = `${chainBase(network)}/scripts/${onChainHash}/cbor`;
      const sizeResp = await fetch(sizeUrl, { headers: { ...chainAuth(blockfrostApiKey) } });
      if (sizeResp.ok) {
        const { cbor: scriptCborHex } = await sizeResp.json();
        if (typeof scriptCborHex === "string") {
          inputRefScriptBytes = scriptCborHex.length / 2;
        }
      }
      console.log(`  ↻ redeploying — on-chain ref-script ${onChainHash} (${inputRefScriptBytes} bytes) != expected ${expectedHash} (will consume ${utxoId} and re-output with the new ref-script)`);
    }
    const cleanUtxosSorted = utxos
      .filter((u) => (u[1].value.assets?.size ?? 0) === 0)
      .sort((a, b) => Number((b[1].value.coins ?? 0n) - (a[1].value.coins ?? 0n)));
    if (cleanUtxosSorted.length === 0) {
      throw new Error(`deployer wallet has no clean (no-token) UTxOs to fund the deploy`);
    }
    const curated = [subHandleUtxo, cleanUtxosSorted[0]];
    console.log(`  curated UTxOs: SubHandle + ${cleanUtxosSorted[0][1].value.coins} lovelace clean`);
    const cborUtxos = curated.map((u) =>
      // Each utxo from fetchBlockfrostUtxos is [TxIn, TxOut] core; re-encode as
      // a single CBOR TransactionUnspentOutput hex string for buildRef…Tx.
      Serialization.TransactionUnspentOutput.fromCore(u).toCbor()
    );

    const built = await buildReferenceScriptDeploymentTx({
      network,
      contractSlug: c.slug,
      handleName: c.handle,
      changeAddress: wallet.address,
      cborUtxos,
      blockfrostApiKey,
      inputRefScriptBytes,
    });
    console.log(`  unsigned txId: ${built.txId}`);
    console.log(`  estimated signed size: ${built.estimatedSignedTxSize}/${built.maxTxSize}`);

    if (dryRun) {
      // Persist the unsigned CBOR so the operator can inspect / sign /
      // submit out-of-band (e.g. via a separate signing host) without
      // re-running the script. POLICY_KEY (derivation 12) is the only
      // signature the chain requires; either sign+submit here or sign
      // externally from this CBOR.
      const outPath = `/tmp/deployContractRefScripts-${network}-${c.slug}-unsigned.tx.cbor.hex`;
      writeFileSync(outPath, built.cborHex);
      console.log(`  dry-run CBOR saved: ${outPath} (${built.cborHex.length / 2} bytes)`);
      deployed.push({ ...c, txId: built.txId, refScriptUtxo: `${built.txId}#0`, status: "dry_run", unsignedCborPath: outPath });
      continue;
    }

    console.log(`  signing...`);
    const signedHex = signTxWithWallet(built.cborHex, wallet);
    console.log(`  submitting...`);
    const txHash = await submitTx({ network, signedTxCborHex: signedHex, blockfrostApiKey });
    console.log(`  ✓ submitted: ${txHash}`);

    console.log(`  waiting for confirmation...`);
    const confirmed = await waitForTxConfirmation(network, blockfrostApiKey, txHash);
    if (!confirmed) {
      throw new Error(`tx ${txHash} did not confirm within timeout`);
    }
    console.log(`  ✓ confirmed`);
    // Blockfrost indexes the UTxO set ~30s behind tx confirmation. Without
    // this wait, the next loop iteration fetches stale wallet UTxOs that
    // still include inputs the just-confirmed tx consumed, and Blockfrost
    // /tx/submit rejects the next tx with BadInputsUTxO (seen on mainnet
    // 2026-05-18 across persdsg→perspz and perspz→perslfc transitions).
    console.log(`  pausing 45s for Blockfrost UTxO indexing...`);
    await new Promise((r) => setTimeout(r, 45_000));
    deployed.push({ ...c, txId: txHash, refScriptUtxo: `${txHash}#0` });
  }

  console.log("\n=== Deploy summary ===");
  for (const d of deployed) {
    console.log(`  ${d.slug}:`);
    console.log(`    handle:        ${d.handle}`);
    console.log(`    txId:          ${d.txId}`);
    console.log(`    refScriptUtxo: ${d.refScriptUtxo}`);
  }
  console.log(
    "\nNext: ensure scripts/addV3HashesToValidContracts.js's tx is signed + submitted " +
      "(hashes already in valid_contracts), then point the BFF V3 path at these refScriptUtxos."
  );
};

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exitCode = 1;
});
