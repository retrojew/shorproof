// Deployment config (devnet). Market order is fixed on-chain: index = market id.
export const CONFIG = {
  cluster: "devnet",
  rpc: (globalThis.location && new URLSearchParams(location.search).get("rpc")) || "https://api.devnet.solana.com",
  programId: "BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi",
  lookupTable: "G73N63DgSzaaaUnVwbjD95Muw1MsQZ8ftGDAU7b5dz5J",
  markets: [
    { sym: "SOL", name: "Solana", oracle: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", feed: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d" },
    { sym: "BTC", name: "Bitcoin", oracle: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo", feed: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43" },
    { sym: "ETH", name: "Ethereum", oracle: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC", feed: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace" },
    { sym: "HYPE", name: "Hyperliquid", oracle: "6usXZCEM4kf1KHGDTzgQLAWtDMNdzLjfAUYSwGKJm19Y", feed: "4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b" },
    { sym: "JUP", name: "Jupiter", oracle: "7dbob1psH1iZBS7qPsm3Kwbf5DzSXK8Jyg31CTgTnxH5", feed: "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996" },
    { sym: "BONK", name: "Bonk", oracle: "DBE3N8uNjhKPRHfANdwGvCZghWXyLPdqdSbEW2XFwBiX", feed: "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419" },
    { sym: "WIF", name: "dogwifhat", oracle: "6B23K3tkb51vLZA14jcEQVCA1pfHptzEHFA93V5dYwbT", feed: "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc" },
    { sym: "JTO", name: "Jito", oracle: "7ajR2zA4MGMMTqRAVjghTKqPPn4kbrj3pYkAVRVwTGzP", feed: "b43660a5f790c69354b0729a5ef9d50d68f1df92107540210b9cccba1f947cc2" },
    { sym: "PYTH", name: "Pyth", oracle: "8vjchtMuJNY4oFQdTi8yCe6mhCaNBFaUbktT482TpLPS", feed: "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff" },
    { sym: "RAY", name: "Raydium", oracle: "Hhipna3EoWR7u8pDruUg8RxhP5F6XLh6SEHMVDmZhWi8", feed: "91568baa8beb53db23eb3fb7f22c6e8bd303d103919e19733f2bb642d3e7987a" },
    { sym: "DOGE", name: "Dogecoin", oracle: "681QkKLoAQrB5h23Ewq9c8rjM19RBuzqwXZf2RPr9Pyw", feed: "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c" },
    { sym: "SUI", name: "Sui", oracle: "GgV3a7YeVRga9prjNGEDBG9NwatSaD8rwjZ4GNjPiXTq", feed: "23d7315113f5b1d3ba7a83604c44b94d79f4fd69af77f804fc7f920a6dc65744" },
  ],
};
