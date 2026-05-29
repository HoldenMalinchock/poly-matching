// End-of-cycle arbitrage scanner — find markets at ≥0.985 (or ≤0.015) close to resolution
// Buy the high-confidence side, hold to redemption for ~1-1.5% in days/weeks.
// Usage: deno run --allow-net find_arb.ts [min-price] [min-volume-1wk] [days-to-end]

const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const MIN_PRICE = parseFloat(Deno.args[0] || "0.97");
const MIN_VOL_1WK = parseFloat(Deno.args[1] || "1000");      // $1k weekly volume — needs some liquidity
const MAX_DAYS_TO_END = parseFloat(Deno.args[2] || "60");    // ≤60 days from resolution
const EVENTS_TO_SCAN = 500;
const FEE_PCT = 0.02;  // 2% taker fee assumption — adjust to your actual fee
const MIN_NET_EDGE_BPS = 30;  // 0.30% minimum net edge after fees

interface Market {
  id: string;
  question: string;
  conditionId: string;
  slug: string;
  endDate?: string;
  endDateIso?: string;
  outcomes: string;        // JSON-stringified
  outcomePrices: string;   // JSON-stringified
  volume?: string;
  volume1wk?: number;
  volume1wkClob?: number;
  acceptingOrders?: boolean;
  enableOrderBook?: boolean;
  closed?: boolean;
  active?: boolean;
  clobTokenIds?: string;
  orderPriceMinTickSize?: number;
  takerBaseFee?: number;
}

interface Event {
  id: string;
  title: string;
  slug: string;
  category?: string;
  closed?: boolean;
  markets?: Market[];
}

interface Opportunity {
  question: string;
  eventTitle: string;
  category: string;
  side: "YES" | "NO";
  price: number;
  edgeBps: number;          // raw cents-to-$1 in basis points
  netEdgeBps: number;       // after fees
  endDate: string;
  daysToEnd: number;
  vol1wk: number;
  conditionId: string;
  tokenId?: string;
  url: string;
}

async function fetchEvents(): Promise<Event[]> {
  const all: Event[] = [];
  let offset = 0;
  const limit = 100;
  while (all.length < EVENTS_TO_SCAN) {
    const url = `${GAMMA_API}/events?active=true&closed=false&limit=${limit}&offset=${offset}&order=volume24hr&ascending=false`;
    const res = await fetch(url);
    if (!res.ok) break;
    const batch: Event[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    await new Promise((r) => setTimeout(r, 50));
  }
  return all;
}

function safeParse(s: string | undefined): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

function evaluateMarket(m: Market, event: Event): Opportunity | null {
  if (!m.acceptingOrders || m.closed) return null;
  if (!m.endDate) return null;

  const endTs = new Date(m.endDate).getTime();
  const daysToEnd = (endTs - Date.now()) / 86400000;
  if (daysToEnd <= 0 || daysToEnd > MAX_DAYS_TO_END) return null;

  const vol1wk = m.volume1wkClob ?? m.volume1wk ?? 0;
  if (vol1wk < MIN_VOL_1WK) return null;

  const outcomes = safeParse(m.outcomes) as string[] | null;
  const prices = safeParse(m.outcomePrices) as string[] | null;
  if (!outcomes || !prices || outcomes.length !== 2 || prices.length !== 2) return null;

  const tokenIds = safeParse(m.clobTokenIds) as string[] | null;

  const yesPrice = parseFloat(prices[0]);
  const noPrice = parseFloat(prices[1]);
  if (isNaN(yesPrice) || isNaN(noPrice)) return null;

  let chosenSide: "YES" | "NO" | null = null;
  let chosenPrice = 0;
  let chosenTokenId: string | undefined;
  if (yesPrice >= MIN_PRICE && yesPrice < 1) {
    chosenSide = "YES"; chosenPrice = yesPrice; chosenTokenId = tokenIds?.[0];
  } else if (noPrice >= MIN_PRICE && noPrice < 1) {
    chosenSide = "NO"; chosenPrice = noPrice; chosenTokenId = tokenIds?.[1];
  }
  if (!chosenSide) return null;

  // Edge per dollar invested:
  // Buy 1/chosenPrice shares per $1 spent. Each redeems for $1. Profit = (1 - chosenPrice) per share.
  // Profit per $ = (1 - chosenPrice) / chosenPrice
  const grossEdge = (1 - chosenPrice) / chosenPrice;
  const netEdge = grossEdge - FEE_PCT;
  const edgeBps = grossEdge * 10000;
  const netEdgeBps = netEdge * 10000;
  if (netEdgeBps < MIN_NET_EDGE_BPS) return null;

  const cat = event.category || "?";
  return {
    question: m.question,
    eventTitle: event.title,
    category: cat,
    side: chosenSide,
    price: chosenPrice,
    edgeBps,
    netEdgeBps,
    endDate: m.endDate.slice(0, 10),
    daysToEnd,
    vol1wk,
    conditionId: m.conditionId,
    tokenId: chosenTokenId,
    url: `https://polymarket.com/event/${event.slug}/${m.slug}`,
  };
}

console.log(`Filters: price≥${MIN_PRICE}, vol1wk≥$${MIN_VOL_1WK}, ≤${MAX_DAYS_TO_END} days to resolution`);
console.log(`Assumed fee: ${(FEE_PCT * 100).toFixed(1)}%, min net edge: ${MIN_NET_EDGE_BPS}bps\n`);

console.log("Fetching active events...");
const events = await fetchEvents();
console.log(`  ${events.length} events fetched\n`);

const opps: Opportunity[] = [];
for (const ev of events) {
  if (!ev.markets) continue;
  for (const m of ev.markets) {
    const op = evaluateMarket(m, ev);
    if (op) opps.push(op);
  }
}

// Rank by: short time-to-end × high net edge × decent volume
// Use a simple compound score: netEdgeBps / sqrt(daysToEnd) — more edge per day waiting
opps.sort((a, b) => (b.netEdgeBps / Math.sqrt(b.daysToEnd)) - (a.netEdgeBps / Math.sqrt(a.daysToEnd)));

console.log(`=== ${opps.length} Arb Candidates Found ===\n`);
console.log(
  `${"Side".padEnd(4)} | ${"Price".padEnd(6)} | ${"Edge".padEnd(7)} | ${"Net".padEnd(7)} | ${"Days".padEnd(5)} | ${"Vol1wk".padEnd(8)} | ${"APR*".padEnd(7)} | Question`,
);
console.log("─".repeat(150));

for (const o of opps.slice(0, 40)) {
  const edgePct = (o.edgeBps / 100).toFixed(2) + "%";
  const netPct = (o.netEdgeBps / 100).toFixed(2) + "%";
  const days = o.daysToEnd.toFixed(1);
  const vol = `$${(o.vol1wk / 1000).toFixed(1)}k`;
  // Annualized return assuming we hold to redemption
  const apr = ((Math.pow(1 + o.netEdgeBps / 10000, 365 / Math.max(o.daysToEnd, 1)) - 1) * 100);
  const aprStr = apr > 999 ? ">999%" : `${apr.toFixed(0)}%`;
  console.log(
    `${o.side.padEnd(4)} | ${o.price.toFixed(3).padEnd(6)} | ${edgePct.padEnd(7)} | ${netPct.padEnd(7)} | ${days.padEnd(5)} | ${vol.padEnd(8)} | ${aprStr.padEnd(7)} | ${o.question.slice(0, 80)}`,
  );
}

console.log(`\n* APR = annualized return if you held to resolution at this net edge. Doesn't account for capital efficiency or risk of wrong-side outcomes.`);
console.log(`\nReview top candidates manually — high price ≠ certainty. Verify the resolution is actually settled.`);
