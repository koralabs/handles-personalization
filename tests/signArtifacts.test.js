// Synthetic end-to-end tests for the offline signing helpers. Every key is a
// fresh disposable BIP32 root generated per run; every transaction is a
// synthetic unsigned CBOR built here. No network, no real keys.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import * as Bip32Module from "@stricahq/bip32ed25519";
import { bech32 } from "bech32";
import cbor from "cbor";

import { Serialization } from "../helpers/cardano-sdk/index.js";
import { skipCborItem } from "../helpers/cardano-sdk/cborSplice.js";
import { signTxWithWallet, signTxWithWallets } from "../helpers/cardano-sdk/signTx.js";
import { getPolicyWallet } from "../helpers/cardano-sdk/policyKeyWallet.js";
import {
  artifactBase,
  blockfrostInputAddressLookup,
  signObserverRegistration,
  signReferenceChain,
  vkeyWitnesses,
} from "../helpers/cardano-sdk/signArtifacts.js";
import { createRateLimitedFetch, RateLimitError, rateLimitWaitMs } from "../helpers/rateLimitedFetch.js";

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "..");
const Bip32PrivateKey = Bip32Module.Bip32PrivateKey ?? Bip32Module.default?.Bip32PrivateKey;

const freshRootKey = async () => {
  const root = await Bip32PrivateKey.fromEntropy(randomBytes(32));
  return bech32.encode("root_xsk", bech32.toWords(root.toBytes()), 1023);
};

const NETWORK = "preview";
const rootKey = await freshRootKey();
const wallet = (derivation, key = rootKey) => getPolicyWallet({ policyKeyBech32: key, derivation, network: NETWORK });

const unsignedTx = ({ inputs, outputAddress, witness = { signatures: new Map() } }) =>
  Serialization.Transaction.fromCore({
    id: "00".repeat(32),
    body: {
      inputs,
      outputs: [{ address: outputAddress, value: { coins: 5_000_000n } }],
      fee: 200_000n,
    },
    witness,
  }).toCbor();

// Raw transaction_body bytes exactly as encoded (element 0 of the
// [body, witness_set, is_valid, aux] array; 0x84 is the 1-byte header).
const bodyBytesOf = (hex) => {
  const buf = Buffer.from(hex, "hex");
  assert.equal(buf[0], 0x84);
  return buf.subarray(1, skipCborItem(buf, 1)).toString("hex");
};

const ed25519Verify = (publicKey, message, signature) =>
  verify(
    null,
    message,
    createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey).toString("base64url") }, format: "jwk" }),
    Buffer.from(signature),
  );

// Mathematically checks every vkey witness against the tx id (body hash).
const assertValidSignatures = (signedHex, expectedPublicKeys) => {
  const txId = Serialization.Transaction.fromCbor(signedHex).toCore().id;
  const witnesses = vkeyWitnesses(signedHex);
  assert.deepEqual(
    witnesses.map(([vkey]) => Buffer.from(vkey).toString("hex")).sort(),
    expectedPublicKeys.map((k) => Buffer.from(k).toString("hex")).sort(),
  );
  for (const [vkey, signature] of witnesses) {
    assert.equal(ed25519Verify(vkey, Buffer.from(txId, "hex"), signature), true);
    const tampered = Buffer.from(txId, "hex");
    tampered[0] ^= 1;
    assert.equal(ed25519Verify(vkey, tampered, signature), false);
  }
};

// A three-tx chain: 05 spends an external (on-chain) UTxO, 06 and 07 spend
// the preceding unsigned tx's output, which exists on no provider.
const buildChain = (signer, { externalTxId = "ab".repeat(32) } = {}) => {
  const nativeScript = { __type: "native", kind: 0, keyHash: signer.publicKeyHash };
  const txs = [];
  let parentInput = { txId: externalTxId, index: 0 };
  for (const [order, name] of [[5, "perspz-reference-script"], [6, "perslfc-reference-script"], [7, "persprx-reference-script"]]) {
    const witness = order === 5 ? { signatures: new Map(), scripts: [nativeScript] } : { signatures: new Map() };
    const hex = unsignedTx({ inputs: [parentInput], outputAddress: signer.address, witness });
    const txId = Serialization.Transaction.fromCbor(hex).toCore().id;
    txs.push({ order, name, txId, hex });
    parentInput = { txId, index: 0 };
  }
  const manifest = {
    network: NETWORK,
    transactions: [{ order: 4, name: "pz-settings", txId: "cd".repeat(32) }, ...txs.map(({ order, name, txId }) => ({ order, name, txId }))],
  };
  return { manifest, txs, externalTxId };
};

test("reference chain: signs each tx once with derivation 12, body and witnesses verified", async () => {
  const signer = wallet(12);
  const { manifest, txs, externalTxId } = buildChain(signer);
  const lookups = [];
  const results = await signReferenceChain({
    manifest,
    network: NETWORK,
    fromOrder: 5,
    wallet: signer,
    readUnsigned: (entry) => txs.find((t) => t.order === entry.order).hex,
    lookupInputAddress: async (txId, index) => {
      lookups.push(`${txId}#${index}`);
      return signer.address;
    },
  });
  // Only the external parent is looked up; chained parents come from memory.
  assert.deepEqual(lookups, [`${externalTxId}#0`]);
  assert.deepEqual(results.map((r) => r.entry.order), [5, 6, 7]);
  for (const [i, { signed, txId }] of results.entries()) {
    assert.equal(txId, txs[i].txId);
    assert.deepEqual(bodyBytesOf(signed), bodyBytesOf(txs[i].hex));
    assertValidSignatures(signed, [signer.publicKey]);
  }
  // The pre-existing native-script witness survives signing.
  assert.equal(Serialization.Transaction.fromCbor(results[0].signed).toCore().witness.scripts.length, 1);
});

test("reference chain: wrong owner in chained parent output is rejected", async () => {
  const signer = wallet(12);
  const other = wallet(11);
  const { manifest, txs } = buildChain(signer);
  // Rebuild 06 so its output goes to derivation 11; 07 spends it.
  const tx6 = unsignedTx({ inputs: [{ txId: txs[0].txId, index: 0 }], outputAddress: other.address });
  const id6 = Serialization.Transaction.fromCbor(tx6).toCore().id;
  const tx7 = unsignedTx({ inputs: [{ txId: id6, index: 0 }], outputAddress: signer.address });
  const id7 = Serialization.Transaction.fromCbor(tx7).toCore().id;
  manifest.transactions[2].txId = id6;
  manifest.transactions[3].txId = id7;
  const hexes = { 5: txs[0].hex, 6: tx6, 7: tx7 };
  await assert.rejects(
    signReferenceChain({
      manifest, network: NETWORK, fromOrder: 5, wallet: signer,
      readUnsigned: (e) => hexes[e.order],
      lookupInputAddress: async () => signer.address,
    }),
    /7: input .* is not controlled by the signing wallet/,
  );
});

test("reference chain: wrong owner on external input and missing output are rejected", async () => {
  const signer = wallet(12);
  const { manifest, txs } = buildChain(signer);
  const base = { manifest, network: NETWORK, fromOrder: 5, wallet: signer, readUnsigned: (e) => txs.find((t) => t.order === e.order).hex };
  await assert.rejects(signReferenceChain({ ...base, lookupInputAddress: async () => wallet(1).address }), /5: input .* not controlled/);
  await assert.rejects(signReferenceChain({ ...base, lookupInputAddress: async () => undefined }), /5: input .* not controlled/);
});

test("reference chain: tampered manifests are rejected", async () => {
  const signer = wallet(12);
  const { manifest, txs } = buildChain(signer);
  const base = { network: NETWORK, fromOrder: 5, wallet: signer, readUnsigned: (e) => txs.find((t) => t.order === e.order).hex, lookupInputAddress: async () => signer.address };
  const clone = () => structuredClone(manifest);

  const wrongId = clone();
  wrongId.transactions[2].txId = "ef".repeat(32);
  await assert.rejects(signReferenceChain({ ...base, manifest: wrongId }), /6: unsigned tx ID does not match manifest/);

  const reordered = clone();
  [reordered.transactions[1], reordered.transactions[2]] = [reordered.transactions[2], reordered.transactions[1]];
  await assert.rejects(signReferenceChain({ ...base, manifest: reordered }), /unique ascending/);

  const traversal = clone();
  traversal.transactions[1].name = "../escape";
  await assert.rejects(signReferenceChain({ ...base, manifest: traversal }), /invalid name/);

  const otherNetwork = { ...clone(), network: "mainnet" };
  await assert.rejects(signReferenceChain({ ...base, manifest: otherNetwork }), /network is mainnet, expected preview/);

  await assert.rejects(signReferenceChain({ ...base, manifest: clone(), network: "testnet" }), /network must be one of/);
});

test("observer registration: two witnesses from derivations 1 and 3, both verify", () => {
  const funding = wallet(1);
  const collateral = wallet(3);
  const unsignedHex = unsignedTx({ inputs: [{ txId: "12".repeat(32), index: 1 }], outputAddress: funding.address });
  const { txId, signed } = signObserverRegistration({ unsignedHex, wallets: [funding, collateral] });
  assert.equal(txId, Serialization.Transaction.fromCbor(unsignedHex).toCore().id);
  assert.deepEqual(bodyBytesOf(signed), bodyBytesOf(unsignedHex));
  assertValidSignatures(signed, [funding.publicKey, collateral.publicKey]);
  assert.throws(() => signObserverRegistration({ unsignedHex, wallets: [funding] }), /needs 2 signing wallets, got 1/);
  assert.throws(() => signObserverRegistration({ unsignedHex, wallets: [funding, funding] }), /signing wallets must be distinct/);
});

test("multi-wallet signer preserves a witness set over 64 KiB on Node 26", () => {
  const funding = wallet(1);
  const unsignedHex = unsignedTx({ inputs: [{ txId: "91".repeat(32), index: 0 }], outputAddress: funding.address });
  const expectedHash = Buffer.from(Serialization.Transaction.fromCbor(unsignedHex).toCore().id, "hex");
  const expected = Array.from({ length: 700 }, (_, i) => {
    const publicKey = Buffer.alloc(32);
    publicKey.writeUInt32BE(i);
    return [publicKey, Buffer.alloc(64, i % 251)];
  });
  const wallets = expected.map(([publicKey, signature]) => ({
    publicKey,
    privateKey: { sign: (hash) => { assert.deepEqual(hash, expectedHash); return signature; } },
  }));
  const signed = signTxWithWallets(unsignedHex, wallets);
  assert.ok(Buffer.from(signed, "hex").length > 64 * 1024);
  assert.equal(bodyBytesOf(signed), bodyBytesOf(unsignedHex));
  assert.deepEqual(vkeyWitnesses(signed), expected);
});

test("rate limit: waits for Retry-After, remembers it across calls, never retries early", async () => {
  let clock = 1_000_000;
  const sleeps = [];
  const calls = [];
  const responses = [
    new Response("{}", { status: 429, headers: { "retry-after": "7" } }),
    new Response(JSON.stringify({ outputs: [{ output_index: 0, address: "addr_x" }] }), { status: 200, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "3" } }),
    new Response(JSON.stringify({ outputs: [] }), { status: 200 }),
  ];
  const fetchFn = async () => { calls.push(clock); return responses.shift(); };
  const sleep = async (ms) => { sleeps.push(ms); clock += ms; };
  const lookup = createRateLimitedFetch({ key: "t", fetchFn, now: () => clock, sleep, state: new Map() });
  assert.equal((await lookup("u")).status, 200);
  assert.equal((await lookup("u")).status, 200);
  assert.deepEqual(sleeps, [7000, 3000]);
  assert.deepEqual(calls, [1_000_000, 1_007_000, 1_010_000]);
});

test("rate limit: long or unstated waits fail with the wait and never leak the project id", async () => {
  const secret = "previewSECRETprojectid123";
  const tooLong = async () => new Response(JSON.stringify({ retry_after: 600 }), { status: 429 });
  const lookup = blockfrostInputAddressLookup({ network: NETWORK, apiKey: secret, state: new Map(), fetchFn: tooLong, now: () => 0, sleep: async () => assert.fail("must not sleep"), maxWaitMs: 60_000 });
  await assert.rejects(lookup("aa".repeat(32), 0), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.waitMs, 600_000);
    assert.match(error.message, /wait 600s/);
    assert.doesNotMatch(error.message + error.stack, new RegExp(secret));
    return true;
  });
  const failing = blockfrostInputAddressLookup({ network: "preprod", apiKey: secret, state: new Map(), fetchFn: async () => new Response("no", { status: 403 }) });
  await assert.rejects(failing("bb".repeat(32), 2), (error) => {
    assert.match(error.message, /#2: Blockfrost HTTP 403/);
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
  const state = new Map();
  let fetched = 0;
  const noWait = createRateLimitedFetch({ key: "t", state, now: () => 0, fetchFn: async () => { fetched += 1; return new Response("", { status: 429 }); } });
  await assert.rejects(noWait("u"), /no stated wait/);
  await assert.rejects(noWait("u"), /no stated wait/);
  assert.equal(fetched, 1);
  for (const remaining of ["x-ratelimit-remaining", "ratelimit-remaining"]) {
    let requests = 0;
    const limited = createRateLimitedFetch({
      key: remaining, state: new Map(), now: () => 0,
      fetchFn: async () => { requests += 1; return new Response("{}", { headers: { [remaining]: "0" } }); },
    });
    assert.equal((await limited("u")).status, 200);
    await assert.rejects(limited("u"), /no stated wait/);
    assert.equal(requests, 1);
  }
});

// ----- CLI via child process, disposable key only, clean environment -----

const cliEnv = (extra = {}) => ({ PATH: process.env.PATH, ...extra });
const node = process.execPath;

test("CLI: signReferenceChain signs to a separate out dir, needs a lookup key source, refuses overwrite", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-chain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signer = wallet(12);
  const { manifest, txs, externalTxId } = buildChain(signer);
  for (const tx of txs) writeFileSync(path.join(dir, `${artifactBase(tx)}.cbor.hex`), `${tx.hex}\n`);
  const manifestPath = path.join(dir, "custom-manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const keyFile = path.join(dir, "disposable.xsk");
  writeFileSync(keyFile, rootKey, { mode: 0o600 });
  const outDir = mkdtempSync(path.join(dir, "out-"));
  const args = ["scripts/signReferenceChain.js", "--dir", dir, "--manifest", manifestPath, "--out-dir", outDir, "--network", NETWORK, "--key-file", keyFile];
  const fake = { FAKE_BLOCKFROST_UTXOS: JSON.stringify({ [externalTxId]: [{ output_index: 0, address: signer.address }] }), FAKE_BF: "disposable-project" };

  // Order 5 spends an external UTxO: with no lookup key source it stops before writing anything.
  await assert.rejects(run(node, args, { cwd: repo, env: cliEnv() }), (error) =>
    /outside the chain; --blockfrost-key-env is required/.test(error.stderr) && !error.stderr.includes(rootKey));

  const { stdout } = await run(node, ["--import", "./tests/support/fakeBlockfrostFetch.mjs", ...args, "--blockfrost-key-env", "FAKE_BF"], { cwd: repo, env: cliEnv(fake) });
  assert.deepEqual(stdout.trim().split("\n"), txs.map((tx) => `${tx.order} ${tx.txId}`));
  for (const tx of txs) {
    const signed = readFileSync(path.join(outDir, `${artifactBase(tx)}.signed.cbor.hex`), "utf8").trim();
    assert.deepEqual(bodyBytesOf(signed), bodyBytesOf(tx.hex));
    assertValidSignatures(signed, [signer.publicKey]);
    assert.equal(readFileSync(path.join(dir, `${artifactBase(tx)}.cbor.hex`), "utf8").trim(), tx.hex);
  }
  assert.equal(existsSync(path.join(dir, `${artifactBase(txs[0])}.signed.cbor.hex`)), false);

  // A rerun must not clobber existing signed artifacts.
  const before = readFileSync(path.join(outDir, `${artifactBase(txs[2])}.signed.cbor.hex`), "utf8");
  await assert.rejects(run(node, ["--import", "./tests/support/fakeBlockfrostFetch.mjs", ...args, "--blockfrost-key-env", "FAKE_BF"], { cwd: repo, env: cliEnv(fake) }),
    (error) => /refusing to overwrite existing file/.test(error.stderr));
  assert.equal(readFileSync(path.join(outDir, `${artifactBase(txs[2])}.signed.cbor.hex`), "utf8"), before);

  // A different disposable key does not own the inputs.
  const strangerFile = path.join(dir, "stranger.xsk");
  writeFileSync(strangerFile, await freshRootKey(), { mode: 0o600 });
  const otherOut = mkdtempSync(path.join(dir, "out-"));
  await assert.rejects(run(node, ["--import", "./tests/support/fakeBlockfrostFetch.mjs", ...args.slice(0, 6), otherOut, "--network", NETWORK, "--key-file", strangerFile, "--blockfrost-key-env", "FAKE_BF"], { cwd: repo, env: cliEnv(fake) }),
    (error) => /5: input .* not controlled by the signing wallet/.test(error.stderr));
});

test("CLI: signObserverRegistration writes two verified witnesses and protects inputs", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-observer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const funding = wallet(1);
  const collateral = wallet(3);
  const unsignedHex = unsignedTx({ inputs: [{ txId: "34".repeat(32), index: 0 }], outputAddress: funding.address });
  const input = path.join(dir, "08-register-observers.unsigned.cbor.hex");
  writeFileSync(input, `${unsignedHex}\n`);
  const output = path.join(dir, "08-register-observers.signed.cbor.hex");
  const env = cliEnv({ DISPOSABLE_ROOT_KEY: rootKey });
  const base = ["scripts/signObserverRegistration.js", "--in", input, "--network", NETWORK, "--key-env", "DISPOSABLE_ROOT_KEY"];

  const { stdout } = await run(node, [...base, "--out", output], { cwd: repo, env });
  const summary = JSON.parse(stdout);
  assert.equal(summary.txId, Serialization.Transaction.fromCbor(unsignedHex).toCore().id);
  assert.equal(summary.vkeyWitnesses, 2);
  const signed = readFileSync(output, "utf8").trim();
  assert.deepEqual(bodyBytesOf(signed), bodyBytesOf(unsignedHex));
  assertValidSignatures(signed, [funding.publicKey, collateral.publicKey]);

  // Output == input (or any existing file) is refused; the unsigned file is untouched.
  await assert.rejects(run(node, [...base, "--out", input], { cwd: repo, env }), (e) => /refusing to overwrite/.test(e.stderr));
  assert.equal(readFileSync(input, "utf8").trim(), unsignedHex);
  // Key source must be explicit and present; the error names the variable, not a value.
  await assert.rejects(run(node, [...base.slice(0, 5), "--out", path.join(dir, "x.hex")], { cwd: repo, env }), (e) => /--key-file PATH or --key-env NAME/.test(e.stderr));
  await assert.rejects(run(node, [...base.slice(0, 5), "--key-env", "MISSING_KEY", "--out", path.join(dir, "x.hex")], { cwd: repo, env }), (e) => /MISSING_KEY is not set/.test(e.stderr));
  await assert.rejects(run(node, [...base, "--derivations", "1,1", "--out", path.join(dir, "x.hex")], { cwd: repo, env }), (e) => /two distinct integers/.test(e.stderr) && !e.stderr.includes(rootKey));
  assert.equal(existsSync(path.join(dir, "x.hex")), false);
});

// ----- Review hardening (raw body bytes, rate-limit signals, redaction, ranges) -----

test("raw body bytes: non-canonical encoding is preserved byte-for-byte; SDK re-encoding is detected", () => {
  const signer = wallet(12);
  const tagged = unsignedTx({ inputs: [{ txId: "56".repeat(32), index: 0 }], outputAddress: signer.address });
  // Same body with the inputs set written as a plain array (no tag 258).
  const taggedBody = bodyBytesOf(tagged);
  assert.ok(taggedBody.startsWith("a300d9010281"));
  const plainBody = `a30081${taggedBody.slice("a300d9010281".length)}`;
  const plain = tagged.replace(taggedBody, plainBody);
  const plainId = Serialization.TransactionBody.fromCbor(plainBody).hash();
  assert.notEqual(plainId, Serialization.Transaction.fromCbor(tagged).toCore().id);

  const { signed, txId } = signObserverRegistration({ unsignedHex: plain, wallets: [signer, wallet(13)] });
  assert.equal(txId, plainId);
  assert.equal(bodyBytesOf(signed), plainBody);
  assertValidSignatures(signed, [signer.publicKey, wallet(13).publicKey]);
  assert.equal(bodyBytesOf(signTxWithWallet(plain, signer)), plainBody);

  // Negative control: a decode/re-encode round trip changes the raw body
  // (and therefore the tx id) and the raw comparison catches it.
  const reencoded = Serialization.Transaction.fromCore(Serialization.Transaction.fromCbor(plain).toCore()).toCbor();
  assert.notEqual(bodyBytesOf(reencoded), plainBody);
});

const NOW = 1_000_000_000_000;
const waitFor = (status, headers = {}, body = "") => rateLimitWaitMs(new Response(body, { status, headers }), NOW);

test("rateLimitWaitMs: Retry-After seconds and HTTP date", async () => {
  assert.equal(await waitFor(429, { "retry-after": "7" }), 7000);
  assert.equal(await waitFor(503, { "retry-after": new Date(NOW + 30_000).toUTCString() }), 30_000);
  assert.equal(await waitFor(503, { "retry-after": new Date(NOW - 5_000).toUTCString() }), 0);
});

test("rateLimitWaitMs: reset headers count unless their remaining header shows quota", async () => {
  assert.equal(await waitFor(200, { "ratelimit-reset": "12" }), 12_000); // standalone
  assert.equal(await waitFor(200, { "ratelimit-reset": "12", "ratelimit-remaining": "0" }), 12_000);
  assert.equal(await waitFor(200, { "ratelimit-reset": "12", "ratelimit-remaining": "5" }), null);
  // Epoch-seconds reset vs relative reset.
  assert.equal(await waitFor(200, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 45) }), 45_000);
  assert.equal(await waitFor(200, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "45" }), 45_000);
  assert.equal(await waitFor(200, { "x-ratelimit-remaining": "9", "x-ratelimit-reset": String(NOW / 1000 + 45) }), null);
  assert.equal(await waitFor(200, { "x-ratelimit-reset-after": "2.5" }), 2500);
  assert.equal(await waitFor(200, { "x-ratelimit-reset-after": "2.5", "x-ratelimit-remaining": "3" }), null);
  // The longest stated wait wins.
  assert.equal(await waitFor(429, { "retry-after": "3", "ratelimit-reset": "20" }), 20_000);
  assert.equal(await waitFor(200, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "invalid" }), Infinity);
  assert.equal(await waitFor(429, { "retry-after": "7", "x-ratelimit-remaining": "0" }), 7000);
});

test("rateLimitWaitMs: body waits (Discord retry_after, Google RetryInfo) on error responses", async () => {
  assert.equal(await waitFor(429, {}, JSON.stringify({ retry_after: 1.25 })), 1250);
  assert.equal(await waitFor(503, {}, JSON.stringify({ retry_after: 4 })), 4000);
  assert.equal(await waitFor(200, {}, JSON.stringify({ retry_after: 4 })), null);
  const retryInfo = { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "31.5s" };
  const google = { error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure" }, retryInfo] } };
  assert.equal(await waitFor(429, {}, JSON.stringify(google)), 31_500);
  assert.equal(await waitFor(429, {}, JSON.stringify([google])), 31_500);
  assert.equal(await waitFor(429, {}, "not json"), Infinity);
  assert.equal(await waitFor(200), null);
});

test("rate limit gate: rechecks the shared deadline after sleeping; no fetch before it", async () => {
  const state = new Map([["k", 1000]]);
  let clock = 0;
  const sleeps = [];
  const fetchTimes = [];
  const limited = createRateLimitedFetch({
    key: "k", state, now: () => clock, maxWaitMs: 60_000,
    // While this caller sleeps, another caller pushes the deadline out.
    sleep: async (ms) => { sleeps.push(ms); clock += ms; if (sleeps.length === 1) state.set("k", clock + 500); },
    fetchFn: async () => { fetchTimes.push(clock); assert.ok(clock >= state.get("k")); return new Response("{}"); },
  });
  await limited("u");
  assert.deepEqual(sleeps, [1000, 500]);
  assert.deepEqual(fetchTimes, [1500]);
});

test("rate limit gate: a limit seen by one caller holds back later callers on the same key only", async () => {
  const state = new Map();
  let clock = 0;
  const log = [];
  const sleep = async (ms) => { log.push(`sleep ${ms}`); clock += ms; };
  const make = (key, response) => createRateLimitedFetch({
    key, state, now: () => clock, sleep,
    fetchFn: async () => { log.push(`${key} fetch @${clock}`); return response(); },
  });
  const first = make("api", () => new Response("{}", { headers: { "ratelimit-remaining": "0", "ratelimit-reset": "10" } }));
  const second = make("api", () => new Response("{}"));
  const independent = make("other", () => new Response("{}"));
  await first("u");
  await independent("u");
  await second("u");
  assert.deepEqual(log, ["api fetch @0", "other fetch @0", "sleep 10000", "api fetch @10000"]);
});

test("redaction: Blockfrost fetch exceptions and bad bodies never expose the project id", async () => {
  const secret = "mainnetDISPOSABLEprojectSECRET42";
  const throwing = blockfrostInputAddressLookup({
    network: "mainnet", apiKey: secret, state: new Map(),
    fetchFn: async (url, init) => {
      throw Object.assign(new TypeError(`fetch failed: ${url} project_id=${init.headers.project_id}`), { cause: { code: "ECONNRESET", message: secret } });
    },
  });
  await assert.rejects(throwing("cc".repeat(32), 1), (error) => {
    assert.equal(error.message, `${"cc".repeat(32)}#1: Blockfrost mainnet request failed (ECONNRESET)`);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(`${error.message}${error.stack}`, new RegExp(secret));
    return true;
  });
  const badBody = blockfrostInputAddressLookup({
    network: "mainnet", apiKey: secret, state: new Map(),
    fetchFn: async () => new Response(`not json ${secret}`, { status: 200 }),
  });
  await assert.rejects(badBody("dd".repeat(32), 0), (error) => {
    assert.match(error.message, /Blockfrost mainnet request failed$/);
    assert.doesNotMatch(`${error.message}${error.stack}`, new RegExp(secret));
    return true;
  });
});

test("direct API: fromOrder must be a nonnegative integer", async () => {
  const signer = wallet(12);
  const { manifest, txs } = buildChain(signer);
  for (const fromOrder of [-1, 1.5, Number.NaN, "5"]) {
    await assert.rejects(signReferenceChain({
      manifest, network: NETWORK, fromOrder, wallet: signer,
      readUnsigned: (e) => txs.find((t) => t.order === e.order).hex,
      lookupInputAddress: async () => assert.fail("must not look up"),
    }), /fromOrder must be a nonnegative integer/);
  }
});

test("CLI: index ranges are checked before any key is read; bad keys are never echoed", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-ranges-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "in.hex");
  writeFileSync(input, unsignedTx({ inputs: [{ txId: "78".repeat(32), index: 0 }], outputAddress: wallet(1).address }));
  // MISSING_KEY is unset: an index error proves validation ran before the key read.
  const chain = ["scripts/signReferenceChain.js", "--dir", dir, "--network", NETWORK, "--key-env", "MISSING_KEY"];
  for (const [flag, value] of [["--derivation", "-1"], ["--derivation", "2147483648"], ["--derivation", "abc"], ["--from-order", "-5"], ["--from-order", "1.5"]]) {
    await assert.rejects(run(node, [...chain, flag, value], { cwd: repo, env: cliEnv() }),
      (e) => new RegExp(`${flag} must be an integer from 0 to 2147483647`).test(e.stderr));
  }
  const observer = ["scripts/signObserverRegistration.js", "--in", input, "--out", path.join(dir, "out.hex"), "--network", NETWORK, "--key-env", "MISSING_KEY"];
  for (const value of ["1,-3", "1,2147483648", "1,x"]) {
    await assert.rejects(run(node, [...observer, "--derivations", value], { cwd: repo, env: cliEnv() }),
      (e) => /--derivations must be an integer from 0 to 2147483647/.test(e.stderr));
  }

  // A full disposable key with a corrupted checksum: bech32 would echo it.
  const badKey = `${rootKey.slice(0, -1)}${rootKey.endsWith("q") ? "p" : "q"}`;
  const keyFile = path.join(dir, "bad.xsk");
  writeFileSync(keyFile, badKey, { mode: 0o600 });
  for (const keyArgs of [["--key-file", keyFile], ["--key-env", "BAD_KEY"]]) {
    await assert.rejects(run(node, [...observer.slice(0, 7), ...keyArgs], { cwd: repo, env: cliEnv({ BAD_KEY: badKey }) }), (e) => {
      assert.match(e.stderr, /signing key is not a valid bech32 BIP32 root key/);
      assert.equal(e.stderr.includes(badKey.slice(9, 40)), false);
      assert.equal(e.stderr.includes(rootKey.slice(9, 40)), false);
      return true;
    });
  }
  assert.equal(existsSync(path.join(dir, "out.hex")), false);
});
