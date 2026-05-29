const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";

// ---- Tuning knobs ----
const EVENTS_TO_SCAN = 80;            // active+recent politics events
const HOLDERS_PER_MARKET = 20;        // top holders per market token (API max)
const MAX_WALLETS_TO_ANALYZE = 60;    // cap wallet deep-dives
const ACTIVITY_SAMPLE = 500;          // recent activity per wallet
const SIX_MONTHS_AGO = Date.now() / 1000 - 180 * 86400;

// ---- Copyability filters ----
const MIN_TRADES = 20;
const MAX_TRADES_PER_DAY = 50;
const MIN_AVG_SIZE = 100;
const MAX_AVG_SIZE = 50000;
const MIN_POLITICS_RATIO = 0.40;

const POLITICS_KEYWORDS = [
  "election", "president", "presidential", "senate", "house",
  "governor", "mayor", "primary", "midterm", "ballot", "vote", "voting",
  "congress", "trump", "biden", "harris", "vance", "desantis", "newsom",
  "kamala", "republican", "democrat", "gop", "potus", "vp-", "cabinet",
  "secretary-of", "supreme-court", "scotus", "impeach", "indictment",
  "nominee", "nomination", "convention", "kremlin", "putin", "zelensky",
  "netanyahu", "starmer", "macron", "merz", "ukraine", "tariff", "fed-",
  "interest-rate", "fed-rate",
];

interface Event {
  id: string;
  title: string;
  slug: string;
  active: boolean;
  closed: boolean;
  endDate?: string;
  volume?: number;
  markets?: Array<{ conditionId: string; clobTokenIds?: string }>;
}

interface Holder {
  proxyWallet: string;
  amount: number;
  name?: string;
  pseudonym?: string;
}

interface HolderToken {
  token: string;
  market?: string;
  holders: Holder[];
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
  conditionId: string;
  realizedPnl: number;
  title?: string;
  slug?: string;
  eventSlug?: string;
}

interface WalletScore {
  wallet: string;
  userName: string;
  politicsPnl: number;
  totalClosedPnl: number;
  politicsWins: number;
  politicsTrades: number;
  totalTrades: number;
  politicsRatio: number;
  tradesPerDay: number;
  avgSize: number;
  maxSize: number;
  marketsWithBoth: number;
  uniqueMarkets: number;
  copyabilityScore: number;
  flags: string[];
}

function isPoliticsText(s: string): boolean {
  const lower = s.toLowerCase();
  return POLITICS_KEYWORDS.some((k) => lower.includes(k));
}

async function fetchPoliticsEvents(): Promise<Event[]> {
  const urls = [
    `${GAMMA_API}/events?tag_slug=politics&limit=${EVENTS_TO_SCAN}&active=true&closed=false&order=volume&ascending=false`,
    `${GAMMA_API}/events?tag_slug=politics&limit=${EVENTS_TO_SCAN}&closed=true&order=endDate&ascending=false`,
  ];
  const all: Event[] = [];
  for (const url of urls) {
    const res = await fetch(url);
    if (!res.ok) continue;
    const batch: Event[] = await res.json();
    all.push(...batch);
  }
  // Dedup by id
  const seen = new Set<string>();
  const deduped = all.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  // For closed events, only keep those resolved in last 6 months
  return deduped.filter((e) => {
    if (!e.closed) return true;
    if (!e.endDate) return false;
    return new Date(e.endDate).getTime() / 1000 > SIX_MONTHS_AGO;
  });
}

async function fetchTopHolders(conditionIds: string[]): Promise<HolderToken[]> {
  // Batch into chunks of 5 condition IDs per request
  const all: HolderToken[] = [];
  const chunkSize = 5;
  for (let i = 0; i < conditionIds.length; i += chunkSize) {
    const chunk = conditionIds.slice(i, i + chunkSize);
    const url = `${DATA_API}/holders?market=${chunk.join(",")}&limit=${HOLDERS_PER_MARKET}`;
    const res = await fetch(url);
    if (!res.ok) continue;
    const batch: HolderToken[] = await res.json();
    if (Array.isArray(batch)) all.push(...batch);
    await new Promise((r) => setTimeout(r, 50));
  }
  return all;
}

async function fetchActivity(wallet: string): Promise<Activity[]> {
  const res = await fetch(
    `${DATA_API}/activity?user=${wallet}&limit=${ACTIVITY_SAMPLE}&sortBy=TIMESTAMP`,
  );
  if (!res.ok) return [];
  return await res.json();
}

async function fetchClosedPositions(wallet: string): Promise<ClosedPosition[]> {
  const all: ClosedPosition[] = [];
  let offset = 0;
  const limit = 50;
  while (offset < 500) {
    const res = await fetch(
      `${DATA_API}/closed-positions?user=${wallet}&limit=${limit}&offset=${offset}&sortBy=REALIZEDPNL`,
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

function scoreWallet(
  wallet: string,
  userName: string,
  activities: Activity[],
  closed: ClosedPosition[],
): WalletScore {
  const trades = activities.filter((a) => a.type === "TRADE");
  let politicsTradesCount = 0;
  let politicsTradeSize = 0;
  for (const t of trades) {
    const key = `${t.eventSlug || ""} ${t.slug || ""} ${t.title || ""}`;
    if (isPoliticsText(key)) {
      politicsTradesCount++;
      politicsTradeSize += t.usdcSize;
    }
  }
  const politicsRatio = politicsTradesCount / Math.max(trades.length, 1);

  let politicsPnl = 0;
  let totalClosedPnl = 0;
  let politicsWins = 0;
  for (const p of closed) {
    totalClosedPnl += p.realizedPnl;
    const key = `${p.eventSlug || ""} ${p.slug || ""} ${p.title || ""}`;
    if (isPoliticsText(key)) {
      politicsPnl += p.realizedPnl;
      if (p.realizedPnl > 0) politicsWins++;
    }
  }

  const sizes = trades.map((t) => t.usdcSize).filter((s) => s > 0).sort((a, b) => a - b);
  const sum = sizes.reduce((a, b) => a + b, 0);
  const avgSize = sum / Math.max(sizes.length, 1);
  const maxSize = sizes[sizes.length - 1] || 0;

  const buyMarkets = new Set<string>();
  const sellMarkets = new Set<string>();
  let buys = 0;
  let sells = 0;
  for (const t of trades) {
    if (t.side === "BUY") { buyMarkets.add(t.conditionId); buys++; }
    if (t.side === "SELL") { sellMarkets.add(t.conditionId); sells++; }
  }
  const marketsWithBoth = [...buyMarkets].filter((m) => sellMarkets.has(m)).length;
  const uniqueMarkets = new Set([...buyMarkets, ...sellMarkets]).size;

  const ts = trades.map((t) => t.timestamp).sort((a, b) => a - b);
  const daysActive = ts.length > 1 ? (ts[ts.length - 1] - ts[0]) / 86400 : 1;
  const tradesPerDay = trades.length / Math.max(daysActive, 1);

  let score = 0;
  const flags: string[] = [];
  score += politicsRatio * 30;
  if (tradesPerDay <= 10) score += 20;
  else if (tradesPerDay <= 30) score += 12;
  else if (tradesPerDay > 100) flags.push(`bot-speed (${tradesPerDay.toFixed(0)}/day)`);
  if (avgSize >= 1000 && avgSize <= 25000) score += 20;
  else if (avgSize >= 500 && avgSize <= 50000) score += 10;
  if (avgSize < 100) flags.push(`dust ($${avgSize.toFixed(0)})`);
  if (avgSize > 50000) flags.push(`whale ($${(avgSize / 1000).toFixed(0)}k avg → may move thin markets)`);
  const positionMgmt = marketsWithBoth / Math.max(uniqueMarkets, 1);
  score += positionMgmt * 15;
  if (positionMgmt < 0.1) flags.push("buy-only (no active exits)");
  const balance = 1 - Math.abs(0.5 - buys / Math.max(buys + sells, 1)) * 2;
  score += balance * 10;
  if (trades.length >= 100) score += 5;

  return {
    wallet,
    userName: userName || wallet.slice(0, 10),
    politicsPnl,
    totalClosedPnl,
    politicsWins,
    politicsTrades: politicsTradesCount,
    totalTrades: trades.length,
    politicsRatio,
    tradesPerDay,
    avgSize,
    maxSize,
    marketsWithBoth,
    uniqueMarkets,
    copyabilityScore: Math.round(score),
    flags,
  };
}

function fmtUSD(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

async function main(): Promise<void> {
  console.log(`Step 1: Fetching politics events (active + last 6mo resolved)...`);
  const events = await fetchPoliticsEvents();
  console.log(`  Got ${events.length} politics events\n`);

  // Collect condition IDs from these events
  const conditionIds: string[] = [];
  for (const ev of events) {
    if (!ev.markets) continue;
    for (const m of ev.markets) {
      if (m.conditionId) conditionIds.push(m.conditionId);
    }
  }
  console.log(`Step 2: Pulling top holders from ${conditionIds.length} politics markets...`);

  // Only fetch holders for ACTIVE markets (closed ones have no current holders)
  const activeConditionIds: string[] = [];
  for (const ev of events) {
    if (ev.closed) continue;
    if (!ev.markets) continue;
    for (const m of ev.markets) if (m.conditionId) activeConditionIds.push(m.conditionId);
  }

  const holderTokens = await fetchTopHolders(activeConditionIds);
  console.log(`  Got holder data for ${holderTokens.length} tokens\n`);

  // Aggregate wallet appearances across politics markets
  const walletInfo = new Map<string, { name: string; appearances: number; totalAmount: number }>();
  for (const hb of holderTokens) {
    if (!hb.holders) continue;
    for (const h of hb.holders) {
      const w = h.proxyWallet.toLowerCase();
      const existing = walletInfo.get(w) || { name: "", appearances: 0, totalAmount: 0 };
      existing.appearances++;
      existing.totalAmount += h.amount || 0;
      if (!existing.name && (h.name || h.pseudonym)) existing.name = h.name || h.pseudonym || "";
      walletInfo.set(w, existing);
    }
  }

  // Rank wallets by # of politics markets they appear in (specialist signal)
  const ranked = [...walletInfo.entries()]
    .sort((a, b) => b[1].appearances - a[1].appearances)
    .slice(0, MAX_WALLETS_TO_ANALYZE);

  console.log(`Step 3: Analyzing ${ranked.length} most-active politics wallets...`);

  const results: WalletScore[] = [];
  for (let i = 0; i < ranked.length; i++) {
    const [wallet, info] = ranked[i];
    const [acts, closed] = await Promise.all([
      fetchActivity(wallet),
      fetchClosedPositions(wallet),
    ]);
    if (acts.length === 0 && closed.length === 0) continue;
    const score = scoreWallet(wallet, info.name, acts, closed);
    results.push(score);
    Deno.stdout.writeSync(new TextEncoder().encode("."));
    await new Promise((r) => setTimeout(r, 30));
  }
  console.log("\n");

  // Filter to copyable politics specialists
  const copyable = results.filter(
    (r) =>
      r.politicsRatio >= MIN_POLITICS_RATIO &&
      r.totalTrades >= MIN_TRADES &&
      r.tradesPerDay <= MAX_TRADES_PER_DAY &&
      r.avgSize >= MIN_AVG_SIZE &&
      r.avgSize <= MAX_AVG_SIZE,
  );

  // Rank by politics PNL
  copyable.sort((a, b) => b.politicsPnl - a.politicsPnl);

  console.log(`\n=== Copyable Politics Traders (ranked by Politics PNL) ===`);
  console.log(
    `Filters: politics≥${MIN_POLITICS_RATIO * 100}%, trades≥${MIN_TRADES}, ≤${MAX_TRADES_PER_DAY}/day, avg $${MIN_AVG_SIZE}-$${MAX_AVG_SIZE}\n`,
  );

  if (copyable.length === 0) {
    console.log("No traders matched strict filters. Showing top 20 from analysis by politics PNL:\n");
    results.sort((a, b) => b.politicsPnl - a.politicsPnl);
    printTable(results.slice(0, 20));
  } else {
    printTable(copyable.slice(0, 20));
  }
}

function printTable(rows: WalletScore[]): void {
  console.log(
    `${"User".padEnd(22)} | ${"PolPNL".padEnd(8)} | ${"TotPNL".padEnd(8)} | ${"Score".padEnd(5)} | ${"Pol%".padEnd(5)} | ${"T/day".padEnd(6)} | ${"AvgSz".padEnd(7)} | ${"B+S Mkts".padEnd(8)} | Flags`,
  );
  console.log("─".repeat(130));
  for (const r of rows) {
    console.log(
      `${r.userName.slice(0, 22).padEnd(22)} | ${fmtUSD(r.politicsPnl).padEnd(8)} | ${
        fmtUSD(r.totalClosedPnl).padEnd(8)
      } | ${r.copyabilityScore.toString().padEnd(5)} | ${
        `${(r.politicsRatio * 100).toFixed(0)}%`.padEnd(5)
      } | ${r.tradesPerDay.toFixed(1).padEnd(6)} | ${fmtUSD(r.avgSize).padEnd(7)} | ${
        `${r.marketsWithBoth}/${r.uniqueMarkets}`.padEnd(8)
      } | ${r.flags.join(", ")}`,
    );
  }
}

main();
