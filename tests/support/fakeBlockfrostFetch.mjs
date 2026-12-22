// Test-only preload (node --import) for CLI child processes: replaces global
// fetch so no request leaves the machine. Answers Blockfrost /txs/<id>/utxos
// from FAKE_BLOCKFROST_UTXOS ({ "<txId>": [{ output_index, address }] }) and
// fails loudly on anything else.
const utxos = JSON.parse(process.env.FAKE_BLOCKFROST_UTXOS ?? "{}");
globalThis.fetch = async (url) => {
  const match = /\/txs\/([0-9a-f]{64})\/utxos$/.exec(String(url));
  if (!match || !utxos[match[1]]) throw new Error(`unexpected fetch in test: ${url}`);
  return new Response(JSON.stringify({ outputs: utxos[match[1]] }), { status: 200 });
};
