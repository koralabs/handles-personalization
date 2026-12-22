// Shared plumbing for the offline signing CLIs: argument parsing, explicit
// key loading, and no-overwrite output writes. Keys are read only from the
// source the operator names (--key-file or --key-env); no dotenv loading.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { getPolicyWallet } from "../../helpers/cardano-sdk/policyKeyWallet.js";

const MAX_SOFT_INDEX = 2 ** 31 - 1;

// Nonnegative integer within the non-hardened BIP32 range (also used for
// manifest orders). Validated before any key is read.
export const parseIndex = (value, name) => {
  const text = String(value);
  if (!/^\d+$/.test(text) || Number(text) > MAX_SOFT_INDEX) {
    throw new Error(`${name} must be an integer from 0 to ${MAX_SOFT_INDEX}`);
  }
  return Number(text);
};

// Derives wallets at the credential boundary. bech32/BIP32 errors can echo
// the whole key string, so only a fixed message escapes.
export const deriveWallets = (policyKeyBech32, derivations, network) => {
  try {
    return derivations.map((derivation) => getPolicyWallet({ policyKeyBech32, derivation, network }));
  } catch {
    throw new Error("signing key is not a valid bech32 BIP32 root key");
  }
};

export const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument: ${argv[i]}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${argv[i]} needs a value`);
    args[argv[i].slice(2)] = value;
    i += 1;
  }
  return args;
};

// Reads the bech32 root xprv named by --key-file or --key-env. Errors name
// the source, never the value.
export const readSigningKey = (args, env = process.env) => {
  if (args["key-file"] && args["key-env"]) throw new Error("use only one of --key-file and --key-env");
  if (args["key-file"]) {
    const key = readFileSync(args["key-file"], "utf8").trim();
    if (!key) throw new Error("--key-file is empty");
    return key;
  }
  if (args["key-env"]) {
    const key = env[args["key-env"]]?.trim();
    if (!key) throw new Error(`environment variable ${args["key-env"]} is not set`);
    return key;
  }
  throw new Error("a signing key source is required: --key-file PATH or --key-env NAME");
};

// Refuses to write over any existing file (unsigned inputs included) so a
// rerun can never clobber artifacts. Checks every path before writing any.
export const writeNewFiles = (files) => {
  const seen = new Set();
  for (const { file } of files) {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) throw new Error(`output path repeated: ${file}`);
    seen.add(resolved);
    if (existsSync(resolved)) throw new Error(`refusing to overwrite existing file: ${file}`);
  }
  for (const { file, content } of files) writeFileSync(file, content, { flag: "wx" });
};

export const runCli = (main) => {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
};
