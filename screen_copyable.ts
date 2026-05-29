const API_BASE = "https://data-api.polymarket.com";

// ---- Tuning knobs ----
const LEADERBOARD_SIZE = 50;          // how many top-PNL traders to analyze
const ACTIVITY_SAMPLE = 500;          // recent trades to pull per trader
const POLITICS_MIN_RATIO = 0.50;      // ≥50% of trades must be politics to qualify
const MIN_TRADES = 30;                // need enough trades to score
const MAX_TRADES_PER_DAY = 50;        // exclude high-frequency bots
const MIN_AVG_SIZE = 100;             // skip dust traders ($)
const MAX_AVG_SIZE = 50000;           // skip whales that move markets ($)

// ---- Keyword sets for politics detection ----
const POLITICS_KEYWORDS = [
  "election", "president", "presidential", "senate", "house",
  "governor", "mayor", "primary", "midterm", "ballot", "vote", "voting",
  "congress", "trump", "biden", "harris", "vance", "desantis", "newsom",
  "obama", "kamala", "republican", "democrat", "gop", "dem-",
  "potus", "vp-", "cabinet", "secretary-of", "supreme-court", "scotus",
  "impeach", "indictment", "nominee", "nomination", "convention",
  "kremlin", "putin", "zelensky", "netanyahu", "xi-", "modi",
  "uk-election", "uk-pm", "germany-election", "france-election",
  "starmer", "macron", "merz",
];

const SPORTS_KEYWORDS = [
  "mlb-", "nba-", "nfl-", "nhl-", "epl-", "lib-", "sud-", "ucl-", "uel-",
  "wnba-", "ncaa-", "mls-", "atp-", "wta-", "f1-", "ufc-", "boxing-",
  "ipl-", "t20-", "bundesliga", "laliga", "seriea", "ligue1",
];

interface LeaderboardUser {
  rank: string;
  proxyWallet: string;
  userName: string;
  vol: number;
  pnl: number;
}

interface Activity {
  timestamp: number;
  conditionId: string;
  type: string;
  usdcSize: number;
  side?: string;
  title?: string;
  slug?: string;
  eventSlug?: string;
}

interface TraderScore {
  userName: string;
  wallet: string;
  pnl: number;
  vol: number;
  totalTrades: number;
  politicsRatio: number;
  sportsRatio: number;
  tradesPerDay: number;
  avgSize: number;
  medianSize: number;
  maxSize: number;
  buySellRatio: number;
  marketsWithBoth: number;
  uniqueMarkets: number;
  daysActive: number;
  copyabilityScore: number;
  flags: string[];
}

function classifyText(text: string): "politics" | "sports" | "other" {
  const lower = text.toLowerCase();
  if (POLITICS_KEYWORDS.some((k) => lower.includes(k))) return "politics";
  if (SPORTS_KEYWORDS.some((k) => lower.includes(k))) return "sports";
  return "other";
}

async function fetchLeaderboard(): Promise<LeaderboardUser[]> {
  const res = await fetch(`${API_BASE}/v1/leaderboard?limit=${LEADERBOARD_SIZE}&orderBy=PNL`);
  return await res.json();
}

async function fetchActivity(wallet: string): Promise<Activity[]> {
  const res = await fetch(
    `${API_BASE}/activity?user=${wallet}&limit=${ACTIVITY_SAMPLE}&sortBy=TIMESTAMP`,
  );
  if (!res.ok) return [];
  return await res.json();
}

function scoreTrader(user: LeaderboardUser, activities: Activity[]): TraderScore {
  const trades = activities.filter((a) => a.type === "TRADE");
  const buys = trades.filter((a) => a.side === "BUY").length;
  const sells = trades.filter((a) => a.side === "SELL").length;

  const sizes = trades.map((t) => t.usdcSize).filter((s) => s > 0);
  sizes.sort((a, b) => a - b);
  const sum = sizes.reduce((a, b) => a + b, 0);
  const avgSize = sum / Math.max(sizes.length, 1);
  const medianSize = sizes[Math.floor(sizes.length / 2)] || 0;
  const maxSize = sizes[sizes.length - 1] || 0;

  let politicsCount = 0;
  let sportsCount = 0;
  for (const t of trades) {
    const key = `${t.eventSlug || ""} ${t.slug || ""} ${t.title || ""}`;
    const cls = classifyText(key);
    if (cls === "politics") politicsCount++;
    else if (cls === "sports") sportsCount++;
  }

  const buyMarkets: Set<string> = new Set();
  const sellMarkets: Set<string> = new Set();
  for (const t of trades) {
    if (t.side === "BUY") buyMarkets.add(t.conditionId);
    if (t.side === "SELL") sellMarkets.add(t.conditionId);
  }
  const marketsWithBoth = [...buyMarkets].filter((m) => sellMarkets.has(m)).length;
  const uniqueMarkets = new Set([...buyMarkets, ...sellMarkets]).size;

  const ts = trades.map((t) => t.timestamp).sort((a, b) => a - b);
  const daysActive = ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / 86400 : 0;
  const tradesPerDay = daysActive > 0 ? trades.length / daysActive : trades.length;

  const politicsRatio = politicsCount / Math.max(trades.length, 1);
  const sportsRatio = sportsCount / Math.max(trades.length, 1);
  const buySellRatio = buys / Math.max(sells, 1);
  const positionMgmt = marketsWithBoth / Math.max(uniqueMarkets, 1);

  // Copyability scoring (0-100)
  let score = 0;
  const flags: string[] = [];

  // Politics focus (0-25 pts)
  score += politicsRatio * 25;

  // Trade frequency: peak score at 1-10/day, penalty above (0-20 pts)
  if (tradesPerDay <= 10) score += 20;
  else if (tradesPerDay <= 30) score += 10;
  else if (tradesPerDay <= 100) score += 3;
  else flags.push(`bot-speed (${tradesPerDay.toFixed(0)}/day)`);

  // Position size: peak at $1k-$25k (0-20 pts)
  if (avgSize >= 1000 && avgSize <= 25000) score += 20;
  else if (avgSize >= 500 && avgSize <= 50000) score += 10;
  else if (avgSize < 100) flags.push(`dust ($${avgSize.toFixed(0)} avg)`);
  else if (avgSize > 100000) flags.push(`whale ($${(avgSize / 1000).toFixed(0)}k avg)`);

  // Position management — has both buys & sells (0-15 pts)
  score += positionMgmt * 15;
  if (positionMgmt < 0.1) flags.push("buy-only (no active exits)");

  // Balanced buy/sell (0-10 pts)
  const balance = 1 - Math.abs(0.5 - buys / Math.max(buys + sells, 1)) * 2;
  score += balance * 10;

  // Sample size — enough trades to be meaningful (0-10 pts)
  if (trades.length >= 100) score += 10;
  else if (trades.length >= 30) score += 5;

  if (sportsRatio > 0.5) flags.push(`sports-heavy (${(sportsRatio * 100).toFixed(0)}%)`);

  return {
    userName: user.userName || user.proxyWallet.slice(0, 10),
    wallet: user.proxyWallet,
    pnl: user.pnl,
    vol: user.vol,
    totalTrades: trades.length,
    politicsRatio,
    sportsRatio,
    tradesPerDay,
    avgSize,
    medianSize,
    maxSize,
    buySellRatio,
    marketsWithBoth,
    uniqueMarkets,
    daysActive,
    copyabilityScore: Math.round(score),
    flags,
  };
}

function fmtUSD(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

async function main(): Promise<void> {
  console.log(`Fetching top ${LEADERBOARD_SIZE} traders by PNL...`);
  const users = await fetchLeaderboard();

  console.log(`Analyzing ${users.length} traders...\n`);
  const scores: TraderScore[] = [];

  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    const acts = await fetchActivity(user.proxyWallet);
    if (acts.length === 0) continue;
    const score = scoreTrader(user, acts);
    scores.push(score);
    Deno.stdout.writeSync(new TextEncoder().encode("."));
    await new Promise((r) => setTimeout(r, 30));
  }
  console.log("\n");

  // Filter to politics-focused, copyable candidates
  const candidates = scores.filter(
    (s) =>
      s.politicsRatio >= POLITICS_MIN_RATIO &&
      s.totalTrades >= MIN_TRADES &&
      s.tradesPerDay <= MAX_TRADES_PER_DAY &&
      s.avgSize >= MIN_AVG_SIZE &&
      s.avgSize <= MAX_AVG_SIZE,
  );

  // Rank by PNL within copyable subset
  candidates.sort((a, b) => b.pnl - a.pnl);

  console.log(`\n=== Copyable Politics Traders (ranked by PNL) ===`);
  console.log(`Filters: politics≥${POLITICS_MIN_RATIO * 100}%, trades≥${MIN_TRADES}, ≤${MAX_TRADES_PER_DAY}/day, avg $${MIN_AVG_SIZE}-$${MAX_AVG_SIZE}\n`);

  if (candidates.length === 0) {
    console.log("No traders matched the strict filter. Showing top 15 by copyability score instead:\n");
    scores.sort((a, b) => b.copyabilityScore - a.copyabilityScore);
    printTable(scores.slice(0, 15));
  } else {
    printTable(candidates.slice(0, 15));
  }

  console.log(`\n--- Score breakdown explained ---`);
  console.log(`Politics focus (0-25) + Trade freq (0-20) + Size sweet spot (0-20)`);
  console.log(`+ Position mgmt (0-15) + Buy/sell balance (0-10) + Sample size (0-10) = 0-100\n`);
}

function printTable(rows: TraderScore[]): void {
  console.log(
    `${"User".padEnd(22)} | ${"PNL".padEnd(8)} | ${"Score".padEnd(5)} | ${"Pol%".padEnd(5)} | ${"T/day".padEnd(6)} | ${"AvgSz".padEnd(7)} | ${"Markets".padEnd(8)} | Flags`,
  );
  console.log("─".repeat(120));
  for (const r of rows) {
    const name = r.userName.slice(0, 22).padEnd(22);
    const pnl = fmtUSD(r.pnl).padEnd(8);
    const score = r.copyabilityScore.toString().padEnd(5);
    const pol = `${(r.politicsRatio * 100).toFixed(0)}%`.padEnd(5);
    const tpd = r.tradesPerDay.toFixed(1).padEnd(6);
    const avg = fmtUSD(r.avgSize).padEnd(7);
    const mkts = `${r.marketsWithBoth}/${r.uniqueMarkets}`.padEnd(8);
    const flags = r.flags.join(", ");
    console.log(`${name} | ${pnl} | ${score} | ${pol} | ${tpd} | ${avg} | ${mkts} | ${flags}`);
  }
}

main();
