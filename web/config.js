// Deployment config (devnet).
export const CONFIG = {
  cluster: "devnet",
  rpc: (globalThis.location && new URLSearchParams(location.search).get("rpc")) || "https://api.devnet.solana.com",
  programId: "BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi",
  markets: [
    { sym: "SOL", oracle: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
    { sym: "BTC", oracle: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
    { sym: "ETH", oracle: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
  ],
};
