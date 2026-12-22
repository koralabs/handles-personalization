// Demeter's Blockfrost-compatible API when DEMETER_BLOCKFROST_API_KEY is set (one key per network);
// otherwise hosted Blockfrost with the given key, which ends on 2027-01-31.
const demeterKey = () => process.env.DEMETER_BLOCKFROST_API_KEY?.trim();

export const chainBase = (network) =>
  demeterKey() ? `https://cardano-${network}.blockfrost-m1.dmtr.host` : `https://cardano-${network}.blockfrost.io/api/v0`;

export const chainAuth = (apiKey) => (demeterKey() ? { "dmtr-api-key": demeterKey() } : { project_id: apiKey });
