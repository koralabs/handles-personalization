import { Buffer } from "node:buffer";

import { bech32 } from "bech32";

const KOIOS_HOSTS = {
  mainnet: "https://api.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
};
const KOIOS_PAGE = 1000;
// A wait Koios states holds every later read in this process; nothing here retries.
let koiosBlockedUntil = 0;

const koiosRead = async ({ network, token, fetchFn }, path, body) => {
  const left = Math.ceil((koiosBlockedUntil - Date.now()) / 1000);
  if (left > 0) throw new Error(`Koios stated a wait: do not call again for ${left}s`);
  const response = await fetchFn(`${KOIOS_HOSTS[network]}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Prefer: "count=exact",
      "User-Agent": "kora-deploy/1.0",
    },
    redirect: "error",
    ...(body && { body: JSON.stringify(body) }),
  });
  const limited = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
  const stated = response.headers.get("retry-after") ?? (limited ? response.headers.get("x-ratelimit-reset-after") ?? "60" : null);
  const wait = stated === null ? 0 : /^\d+$/.test(stated) ? Number(stated) : Math.ceil((Date.parse(stated) - Date.now()) / 1000) || 60;
  if (wait > 0) koiosBlockedUntil = Date.now() + wait * 1000;
  if (!response.ok) throw new Error(`Koios ${path.split("?")[0]}: HTTP ${response.status}${wait ? ` (retry after ${wait}s)` : ""}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error(`Koios ${path.split("?")[0]}: unexpected response`);
  return { rows, contentRange: response.headers.get("content-range") };
};

// Locked outputs under the credential: the first page showing one answers. 0 needs the complete counted listing and an
// unchanged tip; anything partial, spent, moved or rate limited throws.
const countLockedOnKoios = async ({ scriptHash, ...from }) => {
  const tip = async () => {
    const { rows } = await koiosRead(from, "/tip");
    if (rows.length !== 1 || !rows[0]?.hash) throw new Error("Koios /tip: no tip");
    return rows[0].hash;
  };
  const before = await tip();
  const seen = new Set();
  let total;
  while (total === undefined || seen.size < total) {
    const offset = seen.size;
    const { rows, contentRange } = await koiosRead(
      from,
      `/credential_utxos?offset=${offset}&limit=${KOIOS_PAGE}&order=tx_hash.asc,tx_index.asc`,
      { _payment_credentials: [scriptHash], _extended: true }
    );
    if (total === undefined && rows.length === 0 && contentRange === "*/0") break;
    const match = /^(\d+)-(\d+)\/(\d+)$/.exec(contentRange ?? "");
    if (!match) throw new Error("Koios /credential_utxos: no exact count");
    const [first, last, count] = match.slice(1).map(Number);
    total ??= count;
    const size = Math.min(KOIOS_PAGE, total - offset);
    if (first !== offset || last !== offset + size - 1 || count !== total || rows.length !== size || size < 1) {
      throw new Error("Koios /credential_utxos: partial or changing listing");
    }
    let locked = 0;
    for (const row of rows) {
      const ref = `${row.tx_hash}#${row.tx_index}`;
      if (seen.has(ref) || row.is_spent !== false || row.payment_cred !== scriptHash || !Array.isArray(row.asset_list)) {
        throw new Error("Koios /credential_utxos: duplicate or unusable output");
      }
      seen.add(ref);
      if (row.asset_list.length) locked++;
    }
    if (locked) return locked;
  }
  if ((await tip()) !== before) throw new Error("The chain tip moved while reading Koios; run again");
  return 0;
};

// Count UTxOs holding anything besides ADA under `scriptHash`'s payment credential (every stake
// variant). Handles locked under a contract version keep needing that version's reference script.
export const countAssetUtxosAtScript = async ({
  scriptHash, network, blockfrostApiKey, koiosToken = process.env.KOIOS_API_BEARER_TOKEN, fetchFn = fetch,
}) => {
  if (koiosToken?.trim()) return countLockedOnKoios({ scriptHash, network, token: koiosToken.trim(), fetchFn });
  // Never on Demeter: its answer for a payment-credential address is not a counted one, and an empty answer would approve a
  // reuse that strands locked assets.
  if (!blockfrostApiKey || blockfrostApiKey === process.env.DEMETER_BLOCKFROST_API_KEY?.trim()) {
    throw new Error("Cannot count the assets locked under the script: set KOIOS_API_BEARER_TOKEN, or a hosted BLOCKFROST_API_KEY");
  }
  const credential = bech32.encode("script", bech32.toWords(Buffer.from(scriptHash, "hex")));
  const host = `https://cardano-${network}.blockfrost.io/api/v0`;
  let count = 0;
  for (let page = 1; ; page++) {
    const response = await fetchFn(`${host}/addresses/${credential}/utxos?count=100&page=${page}`, {
      headers: { "Content-Type": "application/json", project_id: blockfrostApiKey },
    });
    if (response.status === 404) return count;
    if (!response.ok) throw new Error(`Blockfrost credential UTxO fetch for ${credential}: HTTP ${response.status}`);
    const items = await response.json();
    if (!Array.isArray(items) || items.length === 0) return count;
    count += items.filter((item) => item.amount.some((a) => a.unit !== "lovelace")).length;
    if (items.length < 100) return count;
  }
};

// A contract handle may be reused for new script bytes only when nothing is locked under the script
// it currently carries, or another @handlecontract handle still carries (registers) that script. Otherwise that version drops out of the /scripts registry and every handle
// locked there loses its resolvable reference script (mainnet persprx1, 2026-09-10: 281 LBL_100s).
const handlesApiBase = (network) =>
  network === "mainnet" ? "https://api.handle.me" : `https://${network}.api.handle.me`;

// Another @handlecontract handle still carrying `scriptHash` keeps it in the /scripts registry.
const otherHandleCarriesScript = async ({ scriptHash, handleName, network, fetchFn = fetch }) => {
  const response = await fetchFn(`${handlesApiBase(network)}/scripts`, { headers: { "User-Agent": "kora-deploy/1.0" } });
  if (!response.ok) throw new Error(`api /scripts fetch: HTTP ${response.status}`);
  const scripts = await response.json();
  return Object.values(scripts).some((entry) => entry.validatorHash === scriptHash && entry.handle !== handleName);
};

// chainedCarrierScriptHashes: scripts an earlier tx in the same signed batch attaches to another contract
// handle (read from that tx's CBOR) — registered once the batch lands, before this tx can.
export const assertContractHandleReplaceable = async ({ handleName, currentScriptHash, nextScriptHash, network, blockfrostApiKey, chainedCarrierScriptHashes = [] }) => {
  if (!currentScriptHash || currentScriptHash === nextScriptHash) return;
  if (chainedCarrierScriptHashes.includes(currentScriptHash)) return;
  const locked = await countAssetUtxosAtScript({ scriptHash: currentScriptHash, network, blockfrostApiKey });
  if (locked > 0 && !(await otherHandleCarriesScript({ scriptHash: currentScriptHash, handleName, network }))) {
    throw new Error(
      `refusing to replace ${handleName}'s reference script ${currentScriptHash}: ${locked} asset UTxO(s) are still locked under it. ` +
      "Deploy the new script to the next <slug><ordinal>@handlecontract (see adahandle-deployments/common/discover_subhandles.py) instead."
    );
  }
};
