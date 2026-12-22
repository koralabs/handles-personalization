// Sign a buildNamespaceCutover.js manifest chain offline with one policy
// derivation (default 12, the deployer wallet). Writes
// <out-dir>/<NN>-<name>.signed.cbor.hex per signed transaction. Does not submit.
//
//   node scripts/signReferenceChain.js --dir <artifact-dir> --network <preview|preprod|mainnet> \
//     --key-file <xprv-file> | --key-env <VAR> \
//     [--manifest <path>] [--out-dir <dir>] [--from-order 5] [--derivation 12] \
//     [--blockfrost-key-env <VAR>]
//
// Inputs that spend an earlier transaction in the chain are checked against
// that transaction's unsigned outputs. Any other input is looked up on
// Blockfrost (rate-limit aware) and needs --blockfrost-key-env.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

import {
  artifactBase,
  assertNetwork,
  blockfrostInputAddressLookup,
  signReferenceChain,
} from "../helpers/cardano-sdk/signArtifacts.js";
import { deriveWallets, parseArgs, parseIndex, readSigningKey, runCli, writeNewFiles } from "./lib/signingCli.js";

export const main = async (argv, env = process.env) => {
  const args = parseArgs(argv);
  const { dir, network } = args;
  if (!dir) throw new Error("--dir is required");
  assertNetwork(network);
  const manifestPath = args.manifest ?? path.join(dir, "manifest.json");
  const outDir = args["out-dir"] ?? dir;
  const fromOrder = parseIndex(args["from-order"] ?? 5, "--from-order");
  const derivation = parseIndex(args.derivation ?? 12, "--derivation");

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const [wallet] = deriveWallets(readSigningKey(args, env), [derivation], network);
  let lookup;
  const lookupInputAddress = (txId, index) => {
    if (!lookup) {
      const keyVar = args["blockfrost-key-env"];
      if (!keyVar) throw new Error(`input ${txId}#${index} is outside the chain; --blockfrost-key-env is required`);
      lookup = blockfrostInputAddressLookup({ network, apiKey: env[keyVar] });
    }
    return lookup(txId, index);
  };

  const results = await signReferenceChain({
    manifest,
    network,
    fromOrder,
    wallet,
    lookupInputAddress,
    readUnsigned: (entry) => readFileSync(path.join(dir, `${artifactBase(entry)}.cbor.hex`), "utf8"),
  });
  writeNewFiles(results.map(({ entry, signed }) => ({
    file: path.join(outDir, `${artifactBase(entry)}.signed.cbor.hex`),
    content: `${signed}\n`,
  })));
  for (const { entry, txId } of results) console.log(`${entry.order} ${txId}`);
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) runCli((argv) => main(argv));
