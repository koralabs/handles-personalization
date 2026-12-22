// Sign the observer-registration transaction offline with two policy
// derivations (default 1 = funding, 3 = collateral). Does not submit.
//
//   node scripts/signObserverRegistration.js --in <unsigned.cbor.hex> --out <signed.cbor.hex> \
//     --network <preview|preprod|mainnet> --key-file <xprv-file> | --key-env <VAR> \
//     [--derivations 1,3]

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { assertNetwork, signObserverRegistration } from "../helpers/cardano-sdk/signArtifacts.js";
import { deriveWallets, parseArgs, parseIndex, readSigningKey, runCli, writeNewFiles } from "./lib/signingCli.js";

export const main = async (argv, env = process.env) => {
  const args = parseArgs(argv);
  if (!args.in || !args.out) throw new Error("--in and --out are required");
  assertNetwork(args.network);
  const derivations = (args.derivations ?? "1,3").split(",").map((d) => parseIndex(d, "--derivations"));
  if (derivations.length !== 2 || derivations[0] === derivations[1]) {
    throw new Error("--derivations must be two distinct integers, e.g. 1,3");
  }

  const unsignedHex = readFileSync(args.in, "utf8");
  const wallets = deriveWallets(readSigningKey(args, env), derivations, args.network);
  const { txId, signed } = signObserverRegistration({ unsignedHex, wallets });
  writeNewFiles([{ file: args.out, content: `${signed}\n` }]);
  console.log(JSON.stringify({ txId, vkeyWitnesses: wallets.length, output: args.out }));
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) runCli((argv) => main(argv));
