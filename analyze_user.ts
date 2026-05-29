const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";

// CLI: deno run --allow-net analyze_user.ts <username|wallet>
const target = Deno.args[0];
if (!target) {
  console.error("Usage: deno run --allow-net analyze_user.ts <username|wallet>");
  Deno.exit(1);
}

interface LeaderboardUser {
  proxyWallet: string;
  userName: string;
  vol: number;
  pnl: number;
}

interface Activity {
  timestamp: number;
  conditionId: string;
  type: string;
  size: number;
  usdcSize: number;
  price: number;
  side?: string;
  title?: string;
  slug?: string;
  eventSlug?: string;
  outcome?: string;
}

interface ClosedPosition {
  conditionId: string;
  realizedPnl: number;
  totalBought: number;
  avgPrice: number;
  curPrice: number;
  title?: string;
  slug?: string;
  eventSlug?: string;
  outcome?: string;
  timestamp?: number;
  endDate?: string;
}

async function resolveWallet(input: string): Promise<{ wallet: string; userName: string } | null> {
  if (input.startsWith("0x") && input.length === 42) {
    return { wallet: input.toLowerCase(), userName: input };
  }
  // Try leaderboard across known periods
  for (const period of ["", "&timePeriod=ALL"]) {
    const res = await fetch(`${DATA_API}/v1/leaderboard?limit=500${period}&orderBy=PNL`);
    if (!res.ok) continue;
    const list: LeaderboardUser[] = await res.json();
    const found = list.find((u) => u.userName?.toLowerCase() === input.toLowerCase());
    if (found) return { wallet: found.proxyWallet, userName: found.userName };
  }
  // Fall back: scan politics holders
  console.log("  Not in leaderboard, scanning politics market holders...");
  const evRes = await fetch(
    `${GAMMA_API}/events?tag_slug=politics&limit=40&active=true&closed=false&order=volume&ascending=false`,
  );
  const events: Array<{ markets?: Array<{ conditionId: string }> }> = await evRes.json();
  const conditionIds: string[] = [];
  for (const ev of events) {
    if (!ev.markets) continue;
    for (const m of ev.markets) if (m.conditionId) conditionIds.push(m.conditionId);
  }
  const chunkSize = 5;
  for (let i = 0; i < conditionIds.length; i += chunkSize) {
    const chunk = conditionIds.slice(i, i + chunkSize);
    const res = await fetch(`${DATA_API}/holders?market=${chunk.join(",")}&limit=20`);
    if (!res.ok) continue;
    const data: Array<{ holders?: Array<{ proxyWallet: string; name?: string; pseudonym?: string }> }> = await res.json();
    for (const t of data) {
      if (!t.holders) continue;
      for (const h of t.holders) {
        const name = h.name || h.pseudonym || "";
        if (name.toLowerCase() === input.toLowerCase()) {
          return { wallet: h.proxyWallet.toLowerCase(), userName: name };
        }
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return null;
}

async function fetchActivity(wallet: string, max = 2000): Promise<Activity[]> {
  const all: Activity[] = [];
  let offset = 0;
  const limit = 500;
  while (all.length < max) {
    const res = await fetch(
      `${DATA_API}/activity?user=${wallet}&limit=${limit}&offset=${offset}&sortBy=TIMESTAMP`,
    );
    if (!res.ok) break;
    const batch: Activity[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    await new Promise((r) => setTimeout(r, 30));
  }
  return all;
}

async function fetchClosed(wallet: string, max = 500): Promise<ClosedPosition[]> {
  const all: ClosedPosition[] = [];
  let offset = 0;
  const limit = 50;
  while (all.length < max) {
    const res = await fetch(
      `${DATA_API}/closed-positions?user=${wallet}&limit=${limit}&offset=${offset}&sortBy=REALIZEDPNL&sortDirection=DESC`,
    );
    if (!res.ok) break;
    const batch: ClosedPosition[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    await new Promise((r) => setTimeout(r, 30));
  }
  return all;
}

function classify(s: string): "politics" | "sports" | "crypto" | "other" {
  const lower = s.toLowerCase();
  if (/election|president|senate|house|governor|congress|trump|biden|harris|primary|midterm|ballot|kamala|gop|democrat|republican|impeach|nominee|cabinet|scotus|supreme-court|putin|zelensky|netanyahu|starmer|macron|merz|ukraine|tariff|fed-rate|interest-rate/i.test(lower)) return "politics";
  if (/^mlb-|^nba-|^nfl-|^nhl-|^epl-|^lib-|^sud-|^ucl-|^uel-|^wnba-|^ncaa-|^mls-|^atp-|^wta-|^f1-|^ufc-|^boxing-|bundesliga|laliga|seriea|ligue1/i.test(lower)) return "sports";
  if (/bitcoin|btc-|ethereum|eth-|crypto|sol-|solana|memecoin|dogecoin/i.test(lower)) return "crypto";
  return "other";
}

function fmtUSD(n: number): string {
  const abs = Math.abs(n), sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

function analyze(userName: string, wallet: string, acts: Activity[], closed: ClosedPosition[]): void {
  const trades = acts.filter((a) => a.type === "TRADE");
  const buys = trades.filter((t) => t.side === "BUY");
  const sells = trades.filter((t) => t.side === "SELL");

  // Category breakdowns
  const tradeCats: Record<string, number> = { politics: 0, sports: 0, crypto: 0, other: 0 };
  for (const t of trades) {
    const key = `${t.eventSlug || ""} ${t.slug || ""} ${t.title || ""}`;
    tradeCats[classify(key)]++;
  }
  const pnlCats: Record<string, { pnl: number; wins: number; losses: number }> = {
    politics: { pnl: 0, wins: 0, losses: 0 },
    sports: { pnl: 0, wins: 0, losses: 0 },
    crypto: { pnl: 0, wins: 0, losses: 0 },
    other: { pnl: 0, wins: 0, losses: 0 },
  };
  for (const p of closed) {
    const key = `${p.eventSlug || ""} ${p.slug || ""} ${p.title || ""}`;
    const cat = classify(key);
    pnlCats[cat].pnl += p.realizedPnl;
    if (p.realizedPnl > 0) pnlCats[cat].wins++; else pnlCats[cat].losses++;
  }

  // Sizes
  const sizes = trades.map((t) => t.usdcSize).filter((s) => s > 0).sort((a, b) => a - b);
  const sum = sizes.reduce((a, b) => a + b, 0);
  const median = sizes[Math.floor(sizes.length / 2)] || 0;

  // Hold time analysis: per conditionId, time between first buy and first sell
  const firstBuy = new Map<string, number>();
  const firstSell = new Map<string, number>();
  for (const t of trades.slice().sort((a, b) => a.timestamp - b.timestamp)) {
    if (t.side === "BUY" && !firstBuy.has(t.conditionId)) firstBuy.set(t.conditionId, t.timestamp);
    if (t.side === "SELL" && !firstSell.has(t.conditionId)) firstSell.set(t.conditionId, t.timestamp);
  }
  const holds: number[] = [];
  for (const [cid, bts] of firstBuy) {
    const sts = firstSell.get(cid);
    if (sts && sts > bts) holds.push((sts - bts) / 3600); // hours
  }
  holds.sort((a, b) => a - b);
  const medianHoldHrs = holds[Math.floor(holds.length / 2)] || 0;

  // Timeline
  const ts = trades.map((t) => t.timestamp).sort((a, b) => a - b);
  const first = ts[0], last = ts[ts.length - 1];
  const daysActive = (last - first) / 86400;

  console.log(`\n=== Deep-dive: ${userName} ===`);
  console.log(`Wallet: ${wallet}\n`);

  console.log(`--- Sample ---`);
  console.log(`Activities fetched: ${acts.length}, trades: ${trades.length}, closed positions: ${closed.length}`);
  console.log(`First trade: ${new Date(first * 1000).toISOString().slice(0, 10)}`);
  console.log(`Last trade:  ${new Date(last * 1000).toISOString().slice(0, 10)}`);
  console.log(`Days active in sample: ${daysActive.toFixed(1)} (${(trades.length / daysActive).toFixed(1)} trades/day)\n`);

  console.log(`--- Trades by category ---`);
  for (const [cat, n] of Object.entries(tradeCats)) {
    const pct = (n / trades.length) * 100;
    console.log(`  ${cat.padEnd(10)} ${n.toString().padStart(5)} trades (${pct.toFixed(1)}%)`);
  }

  console.log(`\n--- Realized PNL by category (from closed positions) ---`);
  for (const [cat, d] of Object.entries(pnlCats)) {
    const total = d.wins + d.losses;
    const winrate = total > 0 ? (d.wins / total) * 100 : 0;
    console.log(`  ${cat.padEnd(10)} ${fmtUSD(d.pnl).padStart(10)}   ${d.wins}W / ${d.losses}L  (${winrate.toFixed(0)}% win)`);
  }

  console.log(`\n--- Position sizing ---`);
  console.log(`Median: $${median.toFixed(0)}, Avg: $${(sum / trades.length).toFixed(0)}, Max: $${sizes[sizes.length - 1]?.toFixed(0) || 0}`);

  console.log(`\n--- Hold times (markets they bought AND sold) ---`);
  console.log(`Markets with exit: ${holds.length} / ${firstBuy.size} unique buy-markets`);
  if (holds.length > 0) {
    console.log(`Median hold: ${medianHoldHrs.toFixed(1)} hours (${(medianHoldHrs / 24).toFixed(1)} days)`);
  } else {
    console.log(`No active exits found — buy-and-hold pattern`);
  }

  console.log(`\n--- Top 10 winning positions ---`);
  const winners = closed.filter((p) => p.realizedPnl > 0).slice(0, 10);
  for (const p of winners) {
    const cat = classify(`${p.eventSlug || ""} ${p.slug || ""} ${p.title || ""}`);
    const date = p.endDate ? new Date(p.endDate).toISOString().slice(0, 10) : "?";
    console.log(`  ${fmtUSD(p.realizedPnl).padStart(9)} [${cat.padEnd(8)}] ${date}  ${(p.title || p.slug || "").slice(0, 80)}`);
  }

  console.log(`\n--- Top 10 losing positions ---`);
  const losers = closed.filter((p) => p.realizedPnl < 0).sort((a, b) => a.realizedPnl - b.realizedPnl).slice(0, 10);
  for (const p of losers) {
    const cat = classify(`${p.eventSlug || ""} ${p.slug || ""} ${p.title || ""}`);
    const date = p.endDate ? new Date(p.endDate).toISOString().slice(0, 10) : "?";
    console.log(`  ${fmtUSD(p.realizedPnl).padStart(9)} [${cat.padEnd(8)}] ${date}  ${(p.title || p.slug || "").slice(0, 80)}`);
  }

  console.log(`\n--- Last 15 trades ---`);
  const recent = trades.slice(0, 15);
  for (const t of recent) {
    const date = new Date(t.timestamp * 1000).toISOString().slice(0, 16).replace("T", " ");
    const side = (t.side || "?").padEnd(4);
    const size = `$${t.usdcSize.toFixed(0)}`.padStart(8);
    const price = t.price?.toFixed(3) || "?";
    console.log(`  ${date}  ${side} ${size} @ ${price}  ${(t.title || t.slug || "").slice(0, 65)}`);
  }
}

const resolved = await resolveWallet(target);
if (!resolved) {
  console.error(`Could not resolve "${target}"`);
  Deno.exit(1);
}
console.log(`Resolved: ${resolved.userName} → ${resolved.wallet}`);
console.log("Fetching activity + closed positions...");
const [acts, closed] = await Promise.all([
  fetchActivity(resolved.wallet, 2000),
  fetchClosed(resolved.wallet, 500),
]);
analyze(resolved.userName, resolved.wallet, acts, closed);
