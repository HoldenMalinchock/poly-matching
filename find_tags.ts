// Find candidate tags for crypto/macro analysis
const res = await fetch("https://gamma-api.polymarket.com/tags?limit=500");
const tags: Array<{ id: string; label: string; slug: string }> = await res.json();

const buckets = {
  crypto: /crypto|bitcoin|btc|ethereum|eth|solana|sol|coin|defi|nft|web3|stable|usdc|memecoin|dogecoin|altcoin|fed-?rate|interest-?rate|cpi|inflation|gdp|recess|jobs|nfp|payroll|macro|fed|fomc|treasury|yields|bond/i,
};

for (const [name, regex] of Object.entries(buckets)) {
  const matched = tags.filter((t) => regex.test(`${t.label} ${t.slug}`));
  console.log(`\n=== ${name.toUpperCase()} (${matched.length}) ===`);
  for (const t of matched) {
    console.log(`  id=${t.id.padEnd(8)} slug=${t.slug.padEnd(45)} label="${t.label}"`);
  }
}

// Test which tag_slugs actually return events
const testSlugs = ["crypto", "bitcoin", "ethereum", "macro", "fed", "fed-rates", "interest-rates", "monetary-policy", "cpi", "inflation", "economics"];
console.log(`\n=== Testing tag_slugs against events endpoint ===`);
for (const slug of testSlugs) {
  const r = await fetch(`https://gamma-api.polymarket.com/events?tag_slug=${slug}&limit=3&active=true&closed=false`);
  const data = await r.json();
  const n = Array.isArray(data) ? data.length : 0;
  console.log(`  ${slug.padEnd(20)} → ${n} active events`);
}
