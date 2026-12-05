// Deployment config (devnet). The market list lives in markets.js (index = on-chain market id).
export const CONFIG = {
  cluster: "devnet",
  rpc: (globalThis.location && new URLSearchParams(location.search).get("rpc")) || "https://api.devnet.solana.com",
  programId: "BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi",
  lookupTable: (globalThis.process?.env?.ALT) || "Bizv2qVgTqh1g88GsxT1U1ZJfNcJgknqYC1hfEzksaA2",
  // Pyth Pro price proxy (keeps the API key server-side). Node scripts can call Pyth directly.
  priceApi: (globalThis.location ? "" : "https://qday-perps.vercel.app") + "/api/prices",
};
