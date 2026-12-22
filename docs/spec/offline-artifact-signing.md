# Offline Artifact Signing Runbook

Two CLIs sign unsigned transaction artifacts offline. They never submit, never mint, and never touch on-chain state. Submission stays a separate, deliberate operator step (in manifest order for chains).

Code: `helpers/cardano-sdk/signArtifacts.js` (pure, wallets injected), `scripts/signReferenceChain.js`, `scripts/signObserverRegistration.js`, shared CLI plumbing in `scripts/lib/signingCli.js`, HTTP rate-limit gate in `helpers/rateLimitedFetch.js`.

## Key handling

- The root key (bech32 `root_xsk`/xprv) comes only from the source the operator names: `--key-file PATH` or `--key-env NAME`. Nothing loads `.env` files.
- Errors name the key source, never its value. Blockfrost errors carry the tx ref and HTTP status only.
- `--network` is required: `preview`, `preprod` or `mainnet`. It selects the address network for derivations and the Blockfrost host, and must match `manifest.network` when present.

## Manifest chain (`signReferenceChain.js`)

```bash
node scripts/signReferenceChain.js --dir <artifact-dir> --network <net> --key-file <xprv-file> \
  [--manifest <dir>/manifest.json] [--out-dir <dir>] [--from-order 5] [--derivation 12] \
  [--blockfrost-key-env BLOCKFROST_API_KEY]
```

Reads `<dir>/<NN>-<name>.cbor.hex` for every manifest entry with `order >= --from-order` and writes `<out-dir>/<NN>-<name>.signed.cbor.hex`. Checks, all before any file is written:

1. Manifest orders are unique and ascending; tx ids are 64-hex; names are plain file-name tokens.
2. Each unsigned tx id equals the manifest `txId`.
3. Every input belongs to the signing derivation's enterprise address. An input that spends an earlier tx of the chain is resolved from that tx's unsigned outputs in memory (it is not on chain yet; see the chaining rule in the parent `AGENTS.md`). Any other input is looked up on Blockfrost, which needs `--blockfrost-key-env`.
4. Signing leaves the tx id unchanged and adds exactly one vkey witness from the signing key. Existing scripts/redeemers/datums in the witness set are preserved byte-for-byte.

Only key-controlled chains fit this tool (preview/preprod reference handles, derivation 12). Mainnet transactions that carry the settings native-script witness need the operator multisig threshold, not this tool.

## Observer registration (`signObserverRegistration.js`)

```bash
node scripts/signObserverRegistration.js --in <unsigned.cbor.hex> --out <signed.cbor.hex> \
  --network <net> --key-file <xprv-file> [--derivations 1,3]
```

Adds one vkey witness per derivation (default 1 = funding, 3 = collateral) in a single splice, verifies the tx id is unchanged and exactly two witnesses from distinct keys are present.

## Outputs never overwrite

Both CLIs refuse to write over any existing file, including the unsigned input, and check every output path before writing any. Move or remove old signed artifacts deliberately before re-signing.

## Rate limits

Blockfrost lookups go through `createRateLimitedFetch`. Signals honored:

- `Retry-After` (delta seconds or HTTP date) on any response.
- `X-RateLimit-Reset-After`, `X-RateLimit-Reset` and `RateLimit-Reset`, including standalone (no `*-Remaining` header present) and with `*-Remaining: 0`. They are ignored only when the matching `*-Remaining` header shows quota left. Reset values above 10^9 s are read as epoch seconds, smaller ones as relative seconds.
- On any non-2xx response (not only 429), a body `retry_after` in seconds (Discord), or a Google `type.googleapis.com/google.rpc.RetryInfo` entry in `error.details` whose `retryDelay` is `"<seconds>s"` (fractional allowed; the error object may be wrapped in a one-element array).

The longest stated wait sets a process-wide deadline per API host. A caller rechecks that deadline after every sleep (another caller may have extended it), so no request is sent before it. A wait over 60 s, a 429 with no stated wait, or an exhausted quota with no usable reset or other stated wait stops instead of retrying. This hold is process-local; a separate invocation must coordinate any outstanding provider wait before calling.

## Errors and ranges

- Key decoding errors become the fixed message `signing key is not a valid bech32 BIP32 root key` (bech32 errors echo the input).
- Blockfrost transport/body errors become `<tx>#<index>: Blockfrost <network> request failed (<CODE>)`; the project id and request details never appear.
- `--derivation`, `--derivations` and `--from-order` must be integers from 0 to 2^31-1 (non-hardened) and are checked before any key is read.

## Tests

`tests/signArtifacts.test.js` generates fresh disposable BIP32 roots and synthetic unsigned CBOR per run, verifies every Ed25519 signature with Node's crypto and compares the raw transaction_body byte range (including a non-canonical encoding) before and after signing, and drives both CLIs as child processes with a clean environment. CLI network access is replaced by `tests/support/fakeBlockfrostFetch.mjs`; no request leaves the machine.

### Proof (2026-10-05)

- `tests/signArtifacts.test.js`: 18 tests, all part of `npm test`.
- Full `npm test` run with networking disabled (`unshare -rn`): Python 12/12, Node 108/108.
- Negative controls, each reverted after the run; each made exactly its targeted test fail: no deadline recheck after sleep; standalone reset ignored; body waits only on 429; Google `RetryInfo` ignored; key-error redaction removed; Blockfrost-error redaction removed; derivation range check removed; body re-encoded during signing.
- Run logs are kept privately with the reconciliation evidence, not in this repo.
