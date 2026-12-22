import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { bech32 } from "bech32";

import { fetchBlockfrostUtxos } from "../helpers/cardano-sdk/blockfrostUtxo.js";
import { getBlockfrostBuildContext } from "../helpers/cardano-sdk/blockfrostContext.js";
import { countAssetUtxosAtScript } from "../helpers/contractHandleGuard.js";

// Invariant: with a Demeter key the chain reads go to Demeter only, without one nothing changes, and the Demeter key
// never reaches hosted Blockfrost. Failure mode: a read that dies on 2027-01-31, or a key sent to the wrong provider.

const before = process.env.DEMETER_BLOCKFROST_API_KEY;
afterEach(() => {
  if (before === undefined) delete process.env.DEMETER_BLOCKFROST_API_KEY;
  else process.env.DEMETER_BLOCKFROST_API_KEY = before;
});

const parameters = {
  max_tx_size: 16384, max_block_size: 1, max_block_header_size: 1, key_deposit: "1", pool_deposit: "1", e_max: 1, n_opt: 1,
  a0: 0, rho: 0, tau: 0, min_pool_cost: "1", protocol_major_ver: 10, protocol_minor_ver: 0, max_val_size: "1",
  collateral_percent: 1, max_collateral_inputs: 1, price_mem: 0, price_step: 0, max_tx_ex_mem: "1", max_tx_ex_steps: "1",
  max_block_ex_mem: "1", max_block_ex_steps: "1", min_fee_a: 1, min_fee_b: 1, coins_per_utxo_size: "1",
};
const recorder = () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url: new URL(url), headers: init.headers });
    return Response.json(url.endsWith("/parameters") ? parameters : url.includes("/utxos") ? [] : {});
  };
  return { calls, fetchFn };
};
const reads = async (fetchFn) => {
  await getBlockfrostBuildContext("preview", "hosted-key", { fetchFn });
  await fetchBlockfrostUtxos("addr_test1example", "hosted-key", "preview", fetchFn);
};

test("chain reads go to Demeter with its own key when one is set", async () => {
  process.env.DEMETER_BLOCKFROST_API_KEY = "demeter-key";
  const { calls, fetchFn } = recorder();
  await reads(fetchFn);
  assert.equal(calls.length, 4);
  for (const { url, headers } of calls) {
    assert.equal(url.host, "cardano-preview.blockfrost-m1.dmtr.host");
    assert.equal(headers["dmtr-api-key"], "demeter-key");
    assert.equal(headers.project_id, undefined);
  }
});

test("chain reads stay on hosted Blockfrost when no Demeter key is set", async () => {
  delete process.env.DEMETER_BLOCKFROST_API_KEY;
  const { calls, fetchFn } = recorder();
  await reads(fetchFn);
  for (const { url, headers } of calls) {
    assert.deepEqual([url.host, headers.project_id, headers["dmtr-api-key"]], ["cardano-preview.blockfrost.io", "hosted-key", undefined]);
  }
});

test("the locked-asset check never uses Demeter or sends its key to hosted", async () => {
  process.env.DEMETER_BLOCKFROST_API_KEY = "demeter-key";
  delete process.env.KOIOS_API_BEARER_TOKEN;
  const scriptHash = "ab".repeat(28);
  const { calls, fetchFn } = recorder();
  await assert.rejects(countAssetUtxosAtScript({ scriptHash, network: "preview", blockfrostApiKey: "demeter-key", fetchFn }), /set KOIOS_API_BEARER_TOKEN/);
  assert.equal(calls.length, 0);
  assert.equal(await countAssetUtxosAtScript({ scriptHash, network: "preview", blockfrostApiKey: "hosted-key", fetchFn }), 0);
  assert.equal(calls[0].url.host, "cardano-preview.blockfrost.io");
  assert.equal(calls[0].url.pathname.split("/")[4], bech32.encode("script", bech32.toWords(Buffer.from(scriptHash, "hex"))));
  assert.equal(calls[0].headers.project_id, "hosted-key");
});
