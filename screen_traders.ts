// Generic copyable-trader screener — pass tags via CLI
// Usage: deno run --allow-net screen_traders.ts crypto bitcoin ethereum fed-rates interest-rates inflation cpi

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";

const tags = Deno.args.length > 0 ? Deno.args : ["politics"];
console.log(`Screening tags: ${tags.join(", ")}\n`);

const EVENTS_PER_TAG = 50;
const HOLDERS_PER_MARKET = 20;
const MAX_WALLETS = 60;
const ACTIVITY_SAMPLE = 500;
const SIX_MO = Date.now() / 1000 - 180 * 86400;

const MIN_TRADES = 20;
const MAX_TRADES_PER_DAY = 50;
const MIN_AVG_SIZE = 100;
const MAX_AVG_SIZE = 50000;
const MIN_TARGET_RATIO = 0.40;

// Match the tag-aligned keyword set (rough — for category classification of a trader's other trades)
const TAG_KEYWORDS: Record<string, RegExp> = {
  crypto: /bitcoin|btc-|ethereum|eth-|crypto|sol-|solana|memecoin|doge|altcoin|microstrategy|mstr|coinbase|binance|stablecoin/i,
  macro: /fed-?rate|interest-?rate|cpi|inflation|gdp|recession|jobs|nfp|payroll|fomc|yield|bond|treasury|powell/i,
  politics: /election|president|senate|house|governor|congress|trump|biden|harris|primary|midterm|ballot|democrat|republican|scotus|impeach|nominee/i,
  sports: /^mlb-|^nba-|^nfl-|^nhl-|^epl-|^lib-|^sud-|^ucl-|^uel-|^wnba-|^ncaa-|^mls-|^atp-|^wta-|^f1-|^ufc-|^boxing-|bundesliga|laliga|seriea|ligue1/i,
};

interface Event {
  id: string;
  closed?: boolean;
  endDate?: string;
  markets?: Array<{ conditionId: string }>;
}

interface Holder {
  proxyWallet: string;
  amount: number;
  name?: string;
  pseudonym?: string;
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

interface ClosedPosition {
  realizedPnl: number;
  title?: string;
  slug?: string;
  eventSlug?: string;
}

interface Score {
  wallet: string;
  userName: string;
  targetPnl: number;
  totalPnl: number;
  targetTrades: number;
  totalTrades: number;
  targetRatio: number;
  tradesPerDay: number;
  avgSize: number;
  maxSize: number;
  marketsWithBoth: number;
  uniqueMarkets: number;
  score: number;
  flags: string[];
}

function classify(text: string): string {
  const lower = text.toLowerCase();
  for (const [cat, re] of Object.entries(TAG_KEYWORDS)) {
    if (re.test(lower)) return cat;
  }
  return "other";
}

// Does a piece of text match any of the target tags' keyword sets?
function matchesTargetTags(text: string): boolean {
  // Map tag slugs to categories (crypto-ish → crypto, macro-ish → macro)
  const targetCats = new Set<string>();
  for (const t of tags) {
    if (/crypto|bitcoin|ethereum|altcoin|defi|sol/i.test(t)) targetCats.add("crypto");
    if (/fed|rate|cpi|inflation|gdp|macro|economic|fomc/i.test(t)) targetCats.add("macro");
    if (/politic|election/i.test(t)) targetCats.add("politics");
    if (/sport|mlb|nba|nfl|nhl|epl|soccer|football|tennis|f1|ufc/i.test(t)) targetCats.add("sports");
  }
  const cat = classify(text);
  return targetCats.has(cat);
}

async function fetchEvents(): Promise<Event[]> {
  const all: Event[] = [];
  for (const tag of tags) {
    for (const params of [
      `active=true&closed=false&order=volume&ascending=false`,
      `closed=true&order=endDate&ascending=false`,
    ]) {
      const res = await fetch(`${GAMMA_API}/events?tag_slug=${tag}&limit=${EVENTS_PER_TAG}&${params}`);
      if (!res.ok) continue;
      const batch: Event[] = await res.json();
      if (Array.isArray(batch)) all.push(...batch);
    }
  }
  const seen = new Set<string>();
  return all
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return true;
    })
    .filter((e) => {
      if (!e.closed) return true;
      if (!e.endDate) return false;
      return new Date(e.endDate).getTime() / 1000 > SIX_MO;
    });
}

async function fetchHolders(conditionIds: string[]): Promise<Array<{ holders?: Holder[] }>> {
  const all: Array<{ holders?: Holder[] }> = [];
  const chunk = 5;
  for (let i = 0; i < conditionIds.length; i += chunk) {
    const ids = conditionIds.slice(i, i + chunk);
    const res = await fetch(`${DATA_API}/holders?market=${ids.join(",")}&limit=${HOLDERS_PER_MARKET}`);
    if (!res.ok) continue;
    const data = await res.json();
    if (Array.isArray(data)) all.push(...data);
    await new Promise((r) => setTimeout(r, 40));
  }
  return all;
}

async function fetchActivity(wallet: string): Promise<Activity[]> {
  const res = await fetch(`${DATA_API}/activity?user=${wallet}&limit=${ACTIVITY_SAMPLE}&sortBy=TIMESTAMP`);
  if (!res.ok) return [];
  return await res.json();
}

async function fetchClosed(wallet: string): Promise<ClosedPosition[]> {
  const all: ClosedPosition[] = [];
  let offset = 0;
  while (offset < 500) {
    const res = await fetch(
      `${DATA_API}/closed-positions?user=${wallet}&limit=50&offset=${offset}&sortBy=REALIZEDPNL`,
    );
    if (!res.ok) break;
    const batch: ClosedPosition[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 50) break;
    offset += 50;
    await new Promise((r) => setTimeout(r, 30));
  }
  return all;
}

function score(wallet: string, userName: string, acts: Activity[], closed: ClosedPosition[]): Score {
  const trades = acts.filter((a) => a.type === "TRADE");
  let targetTrades = 0;
  for (const t of trades) {
    if (matchesTargetTags(`${t.eventSlug || ""} ${t.slug || ""} ${t.title || ""}`)) targetTrades++;
  }
  const targetRatio = targetTrades / Math.max(trades.length, 1);

  let targetPnl = 0;
  let totalPnl = 0;
  for (const p of closed) {
    totalPnl += p.realizedPnl;
    if (matchesTargetTags(`${p.eventSlug || ""} ${p.slug || ""} ${p.title || ""}`)) targetPnl += p.realizedPnl;
  }

  const sizes = trades.map((t) => t.usdcSize).filter((s) => s > 0).sort((a, b) => a - b);
  const avgSize = sizes.reduce((a, b) => a + b, 0) / Math.max(sizes.length, 1);
  const maxSize = sizes[sizes.length - 1] || 0;

  const buyMarkets = new Set<string>();
  const sellMarkets = new Set<string>();
  let buys = 0, sells = 0;
  for (const t of trades) {
    if (t.side === "BUY") { buyMarkets.add(t.conditionId); buys++; }
    if (t.side === "SELL") { sellMarkets.add(t.conditionId); sells++; }
  }
  const marketsWithBoth = [...buyMarkets].filter((m) => sellMarkets.has(m)).length;
  const uniqueMarkets = new Set([...buyMarkets, ...sellMarkets]).size;

  const ts = trades.map((t) => t.timestamp).sort();
  const days = ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / 86400 : 1;
  const tradesPerDay = trades.length / Math.max(days, 1);

  let s = 0;
  const flags: string[] = [];
  s += targetRatio * 30;
  if (tradesPerDay <= 10) s += 20;
  else if (tradesPerDay <= 30) s += 12;
  if (tradesPerDay > 100) flags.push(`bot-speed(${tradesPerDay.toFixed(0)}/d)`);
  if (avgSize >= 1000 && avgSize <= 25000) s += 20;
  else if (avgSize >= 500) s += 10;
  if (avgSize < 100) flags.push(`dust($${avgSize.toFixed(0)})`);
  if (avgSize > 50000) flags.push(`whale($${(avgSize / 1000).toFixed(0)}k)`);
  const mgmt = marketsWithBoth / Math.max(uniqueMarkets, 1);
  s += mgmt * 15;
  if (mgmt < 0.1) flags.push("buy-only");
  const bal = 1 - Math.abs(0.5 - buys / Math.max(buys + sells, 1)) * 2;
  s += bal * 10;
  if (trades.length >= 100) s += 5;

  return {
    wallet, userName: userName || wallet.slice(0, 10),
    targetPnl, totalPnl, targetTrades, totalTrades: trades.length, targetRatio,
    tradesPerDay, avgSize, maxSize, marketsWithBoth, uniqueMarkets,
    score: Math.round(s), flags,
  };
}

function fmt(n: number): string {
  const a = Math.abs(n), sign = n < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}k`;
  return `${sign}$${a.toFixed(0)}`;
}

console.log(`Step 1: Fetching events for tags...`);
const events = await fetchEvents();
console.log(`  ${events.length} events\n`);

const cids: string[] = [];
const activeCids: string[] = [];
for (const e of events) {
  if (!e.markets) continue;
  for (const m of e.markets) {
    if (!m.conditionId) continue;
    cids.push(m.conditionId);
    if (!e.closed) activeCids.push(m.conditionId);
  }
}

console.log(`Step 2: Fetching top holders for ${activeCids.length} active markets...`);
const holderData = await fetchHolders(activeCids);
console.log(`  ${holderData.length} token holder lists\n`);

const walletAgg = new Map<string, { name: string; appearances: number }>();
for (const h of holderData) {
  if (!h.holders) continue;
  for (const holder of h.holders) {
    const w = holder.proxyWallet.toLowerCase();
    const cur = walletAgg.get(w) || { name: "", appearances: 0 };
    cur.appearances++;
    if (!cur.name) cur.name = holder.name || holder.pseudonym || "";
    walletAgg.set(w, cur);
  }
}

const top = [...walletAgg.entries()].sort((a, b) => b[1].appearances - a[1].appearances).slice(0, MAX_WALLETS);
console.log(`Step 3: Analyzing top ${top.length} wallets...`);

const results: Score[] = [];
for (const [wallet, info] of top) {
  const [acts, closed] = await Promise.all([fetchActivity(wallet), fetchClosed(wallet)]);
  if (acts.length === 0) continue;
  results.push(score(wallet, info.name, acts, closed));
  Deno.stdout.writeSync(new TextEncoder().encode("."));
  await new Promise((r) => setTimeout(r, 30));
}
console.log("\n");

const copyable = results.filter((r) =>
  r.targetRatio >= MIN_TARGET_RATIO &&
  r.totalTrades >= MIN_TRADES &&
  r.tradesPerDay <= MAX_TRADES_PER_DAY &&
  r.avgSize >= MIN_AVG_SIZE &&
  r.avgSize <= MAX_AVG_SIZE,
);
copyable.sort((a, b) => b.targetPnl - a.targetPnl);

console.log(`\n=== Copyable Traders for [${tags.join(",")}] (ranked by target-tag PNL) ===\n`);
if (copyable.length === 0) {
  console.log(`No traders passed strict filter. Showing top 20 from raw analysis by target PNL:\n`);
  results.sort((a, b) => b.targetPnl - a.targetPnl);
  printTable(results.slice(0, 20));
} else {
  printTable(copyable.slice(0, 20));
}

function printTable(rows: Score[]) {
  console.log(
    `${"User".padEnd(22)} | ${"TgtPNL".padEnd(8)} | ${"TotPNL".padEnd(8)} | ${"Score".padEnd(5)} | ${"Tgt%".padEnd(5)} | ${"T/day".padEnd(6)} | ${"AvgSz".padEnd(7)} | ${"B+S".padEnd(7)} | Flags`,
  );
  console.log("─".repeat(130));
  for (const r of rows) {
    console.log(
      `${r.userName.slice(0, 22).padEnd(22)} | ${fmt(r.targetPnl).padEnd(8)} | ${fmt(r.totalPnl).padEnd(8)} | ${
        r.score.toString().padEnd(5)
      } | ${`${(r.targetRatio * 100).toFixed(0)}%`.padEnd(5)} | ${r.tradesPerDay.toFixed(1).padEnd(6)} | ${
        fmt(r.avgSize).padEnd(7)
      } | ${`${r.marketsWithBoth}/${r.uniqueMarkets}`.padEnd(7)} | ${r.flags.join(", ")}`,
    );
  }
}
