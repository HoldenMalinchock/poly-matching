// Polymarket end-of-cycle arb — paper-trading worker for Deno Deploy.
//
// Runs on Deno.cron, persists state in Deno.kv, exposes an HTTP dashboard.
//
// Local: deno run --unstable-cron --unstable-kv --allow-net arb_paper.ts
// Deploy: `deployctl deploy --entrypoint arb_paper.ts` or push to Deno Deploy GitHub-connected project.
//
// HTTP routes:
//   GET  /                → dashboard JSON (balance, equity, positions, stats)
//   GET  /closed          → recent closed trades
//   GET  /log             → audit log
//   POST /trigger         → manually run one tick (settle + scan + open)
//   POST /reset           → wipe all state and restart (CAREFUL)

/// <reference lib="deno.unstable" />

const GAMMA_API = "https://gamma-api.polymarket.com";

// ============ Configuration ============
const STARTING_BANKROLL = 1000;          // simulated starting cash
const POSITION_PCT = 0.04;               // 4% of current equity per trade
const MAX_DEPLOYED_PCT = 0.80;           // never have >80% of equity in open positions
const MIN_TRADE = 5;                     // Polymarket order minimum
const FEE_PCT = 0.02;                    // assumed taker fee
const MIN_NET_EDGE_BPS = 30;             // 0.30% net edge floor
const MIN_PRICE = 0.97;                  // only consider markets at ≥0.97 on one side
const MIN_VOL_1WK = 25000;               // $25k weekly volume — ensures book depth so $40 fills ≈ midpoint
const MAX_DAYS_TO_END = 30;              // ≤30 days to resolution
const TOP_N_PER_RUN = 5;                 // max new positions opened per cron tick
const EVENTS_TO_SCAN = 500;
const CRON_SCHEDULE = "0 * * * *";       // top of every hour

// ============ Types ============
interface Position {
  conditionId: string;
  tokenId: string;
  question: string;
  side: "YES" | "NO";
  shares: number;
  entryPrice: number;
  costBasis: number;     // dollars allocated (pre-fee)
  fee: number;           // assumed fee paid at entry
  endDate: string;
  openedAt: string;
}

interface ClosedTrade extends Position {
  closedAt: string;
  outcome: "YES" | "NO" | "UNKNOWN";
  payout: number;
  pnl: number;
  won: boolean;
}

interface Opportunity {
  question: string;
  conditionId: string;
  tokenId: string;
  side: "YES" | "NO";
  price: number;
  netEdgeBps: number;
  endDate: string;
  daysToEnd: number;
  vol1wk: number;
}

interface MarketRaw {
  id: string;
  question: string;
  conditionId: string;
  endDate?: string;
  outcomes: string;
  outcomePrices: string;
  volume?: string;
  volume1wk?: number;
  volume1wkClob?: number;
  acceptingOrders?: boolean;
  closed?: boolean;
  active?: boolean;
  clobTokenIds?: string;
}

interface EventRaw {
  id: string;
  closed?: boolean;
  markets?: MarketRaw[];
}

// ============ KV helpers ============
const kv = await Deno.openKv();

async function getNumberFromKv(key: Deno.KvKey, fallback: number): Promise<number> {
  const entry = await kv.get<number>(key);
  return entry.value ?? fallback;
}

async function log(type: string, message: string, meta?: unknown): Promise<void> {
  const now = Date.now();
  await kv.set(
    ["log", now, crypto.randomUUID()],
    { type, message, meta, ts: new Date(now).toISOString() },
    { expireIn: 30 * 86400 * 1000 }, // keep 30 days
  );
  console.log(`[${type}] ${message}`);
}

async function getOpenPositions(): Promise<Position[]> {
  const positions: Position[] = [];
  for await (const entry of kv.list<Position>({ prefix: ["positions"] })) {
    positions.push(entry.value);
  }
  return positions;
}

async function getStats() {
  const [totalTrades, wins, losses, totalPnl] = await Promise.all([
    getNumberFromKv(["stats", "totalTrades"], 0),
    getNumberFromKv(["stats", "wins"], 0),
    getNumberFromKv(["stats", "losses"], 0),
    getNumberFromKv(["stats", "totalPnl"], 0),
  ]);
  return { totalTrades, wins, losses, totalPnl };
}

async function ensureInitialized(): Promise<void> {
  const existingBalance = await kv.get<number>(["account", "balance"]);
  if (existingBalance.value !== null) return;
  await kv.atomic()
    .set(["account", "balance"], STARTING_BANKROLL)
    .set(["account", "starting"], STARTING_BANKROLL)
    .set(["account", "initializedAt"], new Date().toISOString())
    .set(["stats", "totalTrades"], 0)
    .set(["stats", "wins"], 0)
    .set(["stats", "losses"], 0)
    .set(["stats", "totalPnl"], 0)
    .commit();
  await log("init", `Initialized paper account with $${STARTING_BANKROLL}`);
}

// Atomic balance adjustment with retry on conflict
async function adjustBalance(delta: number, reason: string): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const currentEntry = await kv.get<number>(["account", "balance"]);
    const nextBalance = (currentEntry.value ?? STARTING_BANKROLL) + delta;
    const commitResult = await kv.atomic()
      .check(currentEntry)
      .set(["account", "balance"], nextBalance)
      .commit();
    if (commitResult.ok) {
      await log("balance", `${reason}: ${delta >= 0 ? "+" : ""}$${delta.toFixed(2)} → balance $${nextBalance.toFixed(2)}`);
      return nextBalance;
    }
  }
  throw new Error("Failed to update balance after retries");
}

// ============ Polymarket helpers ============
function safeParse<T>(jsonString: string | undefined): T | null {
  if (!jsonString) return null;
  try { return JSON.parse(jsonString) as T; } catch { return null; }
}

async function fetchActiveEvents(): Promise<EventRaw[]> {
  const allEvents: EventRaw[] = [];
  let offset = 0;
  const pageSize = 100;
  while (allEvents.length < EVENTS_TO_SCAN) {
    const url = `${GAMMA_API}/events?active=true&closed=false&limit=${pageSize}&offset=${offset}&order=volume24hr&ascending=false`;
    const response = await fetch(url);
    if (!response.ok) break;
    const page: EventRaw[] = await response.json();
    if (!Array.isArray(page) || page.length === 0) break;
    allEvents.push(...page);
    if (page.length < pageSize) break;
    offset += pageSize;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return allEvents;
}

async function fetchMarketByCondition(conditionId: string): Promise<MarketRaw | null> {
  // The gamma /markets endpoint filters by active/closed state. To find a market
  // regardless of state we query both buckets and prefer the closed one if present
  // (means it's resolved).
  const [closedMarkets, activeMarkets] = await Promise.all([
    fetch(`${GAMMA_API}/markets?condition_ids=${conditionId}&closed=true`).then((response) => response.ok ? response.json() : []),
    fetch(`${GAMMA_API}/markets?condition_ids=${conditionId}&closed=false`).then((response) => response.ok ? response.json() : []),
  ]);
  if (Array.isArray(closedMarkets) && closedMarkets.length > 0) return closedMarkets[0];
  if (Array.isArray(activeMarkets) && activeMarkets.length > 0) return activeMarkets[0];
  return null;
}

function evaluateMarket(market: MarketRaw): Opportunity | null {
  if (!market.acceptingOrders || market.closed) return null;
  if (!market.endDate) return null;
  const daysToEnd = (new Date(market.endDate).getTime() - Date.now()) / 86400000;
  if (daysToEnd <= 0 || daysToEnd > MAX_DAYS_TO_END) return null;

  const weeklyVolume = market.volume1wkClob ?? market.volume1wk ?? 0;
  if (weeklyVolume < MIN_VOL_1WK) return null;

  const outcomes = safeParse<string[]>(market.outcomes);
  const prices = safeParse<string[]>(market.outcomePrices);
  const tokenIds = safeParse<string[]>(market.clobTokenIds);
  if (!outcomes || !prices || !tokenIds || outcomes.length !== 2 || prices.length !== 2) return null;

  const yesPrice = parseFloat(prices[0]);
  const noPrice = parseFloat(prices[1]);

  let side: "YES" | "NO" | null = null;
  let price = 0;
  let tokenId = "";
  if (yesPrice >= MIN_PRICE && yesPrice < 1) { side = "YES"; price = yesPrice; tokenId = tokenIds[0]; }
  else if (noPrice >= MIN_PRICE && noPrice < 1) { side = "NO"; price = noPrice; tokenId = tokenIds[1]; }
  if (!side) return null;

  const grossEdge = (1 - price) / price;
  const netEdgeBps = (grossEdge - FEE_PCT) * 10000;
  if (netEdgeBps < MIN_NET_EDGE_BPS) return null;

  return {
    question: market.question,
    conditionId: market.conditionId,
    tokenId,
    side,
    price,
    netEdgeBps,
    endDate: market.endDate.slice(0, 10),
    daysToEnd,
    vol1wk: weeklyVolume,
  };
}

async function findOpportunities(): Promise<Opportunity[]> {
  const events = await fetchActiveEvents();
  const opportunities: Opportunity[] = [];
  for (const event of events) {
    if (!event.markets) continue;
    for (const market of event.markets) {
      const opportunity = evaluateMarket(market);
      if (opportunity) opportunities.push(opportunity);
    }
  }
  // Rank by edge-per-time (more net edge per day of capital lockup is better)
  opportunities.sort((a, b) =>
    (b.netEdgeBps / Math.sqrt(b.daysToEnd)) - (a.netEdgeBps / Math.sqrt(a.daysToEnd))
  );
  return opportunities;
}

// ============ Settlement ============
async function settleResolved(): Promise<void> {
  const openPositions = await getOpenPositions();
  if (openPositions.length === 0) return;

  await log("settle.start", `Checking ${openPositions.length} open positions for resolution`);

  for (const position of openPositions) {
    try {
      const market = await fetchMarketByCondition(position.conditionId);
      if (!market) continue;

      // Resolution detection: market closed + outcomePrices are 1/0 or 0/1
      if (!market.closed) continue;
      const prices = safeParse<string[]>(market.outcomePrices);
      if (!prices || prices.length !== 2) continue;
      const yesPrice = parseFloat(prices[0]);
      const noPrice = parseFloat(prices[1]);
      const yesWon = yesPrice >= 0.99;
      const noWon = noPrice >= 0.99;
      if (!yesWon && !noWon) continue; // ambiguous / not yet settled

      const outcome: "YES" | "NO" = yesWon ? "YES" : "NO";
      const payout = position.side === outcome ? position.shares : 0;
      const pnl = payout - position.costBasis - position.fee;
      const won = pnl > 0;

      const closedTrade: ClosedTrade = {
        ...position,
        closedAt: new Date().toISOString(),
        outcome,
        payout,
        pnl,
        won,
      };

      const closedTradeKey: Deno.KvKey = ["closed", Date.now(), position.conditionId];
      await kv.atomic()
        .delete(["positions", position.conditionId])
        .set(closedTradeKey, closedTrade)
        .commit();

      await adjustBalance(
        payout,
        `SETTLE ${position.side} "${position.question.slice(0, 50)}" → ${outcome} | ${won ? "WIN" : "LOSS"} pnl=$${pnl.toFixed(2)}`,
      );

      const [totalTradesEntry, winsEntry, lossesEntry, totalPnlEntry] = await Promise.all([
        kv.get<number>(["stats", "totalTrades"]),
        kv.get<number>(["stats", "wins"]),
        kv.get<number>(["stats", "losses"]),
        kv.get<number>(["stats", "totalPnl"]),
      ]);
      await kv.atomic()
        .set(["stats", "totalTrades"], (totalTradesEntry.value ?? 0) + 1)
        .set(["stats", "wins"], (winsEntry.value ?? 0) + (won ? 1 : 0))
        .set(["stats", "losses"], (lossesEntry.value ?? 0) + (won ? 0 : 1))
        .set(["stats", "totalPnl"], (totalPnlEntry.value ?? 0) + pnl)
        .commit();
    } catch (error) {
      await log(
        "settle.error",
        `Failed to settle ${position.conditionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

// ============ Open new positions ============
async function openNewPositions(): Promise<void> {
  let cashBalance = await getNumberFromKv(["account", "balance"], STARTING_BANKROLL);
  const openPositions = await getOpenPositions();
  const deployedCapital = openPositions.reduce(
    (sum, position) => sum + position.costBasis + position.fee,
    0,
  );
  const totalEquity = cashBalance + deployedCapital;
  const deploymentRoom = totalEquity * MAX_DEPLOYED_PCT - deployedCapital;

  if (deploymentRoom < MIN_TRADE) {
    await log(
      "open.skip",
      `Deployment cap reached: deployed=$${deployedCapital.toFixed(2)} of $${(totalEquity * MAX_DEPLOYED_PCT).toFixed(2)} cap`,
    );
    return;
  }
  if (cashBalance < MIN_TRADE) {
    await log("open.skip", `Cash balance $${cashBalance.toFixed(2)} < min trade $${MIN_TRADE}`);
    return;
  }

  const opportunities = await findOpportunities();
  await log("scan", `Found ${opportunities.length} arb candidates`);

  const conditionIdsAlreadyOpen = new Set(openPositions.map((position) => position.conditionId));
  let openedCount = 0;
  let remainingDeploymentRoom = deploymentRoom;

  for (const opportunity of opportunities) {
    if (openedCount >= TOP_N_PER_RUN) break;
    if (conditionIdsAlreadyOpen.has(opportunity.conditionId)) continue;
    if (cashBalance < MIN_TRADE || remainingDeploymentRoom < MIN_TRADE) break;

    const targetAllocation = totalEquity * POSITION_PCT;
    const allocation = Math.max(
      MIN_TRADE,
      Math.min(targetAllocation, cashBalance, remainingDeploymentRoom),
    );
    if (allocation < MIN_TRADE) continue;

    const fee = allocation * FEE_PCT;
    const costBasis = allocation - fee;
    const shares = costBasis / opportunity.price;

    const newPosition: Position = {
      conditionId: opportunity.conditionId,
      tokenId: opportunity.tokenId,
      question: opportunity.question,
      side: opportunity.side,
      shares,
      entryPrice: opportunity.price,
      costBasis,
      fee,
      endDate: opportunity.endDate,
      openedAt: new Date().toISOString(),
    };

    await kv.set(["positions", opportunity.conditionId], newPosition);
    cashBalance = await adjustBalance(
      -allocation,
      `BUY ${opportunity.side} ${shares.toFixed(2)}sh @ ${opportunity.price.toFixed(3)} ($${allocation.toFixed(2)}) | "${opportunity.question.slice(0, 50)}"`,
    );
    remainingDeploymentRoom -= allocation;
    openedCount++;
  }

  await log("open.done", `Opened ${openedCount} new positions this tick`);
}

// ============ Cron tick ============
async function runCronTick(): Promise<void> {
  try {
    await ensureInitialized();
    await log("tick", `Cron fired`);
    await settleResolved();
    await openNewPositions();
  } catch (error) {
    await log("tick.error", `Tick failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

Deno.cron("polymarket-arb-paper", CRON_SCHEDULE, runCronTick);

// ============ HTTP dashboard ============
Deno.serve(async (request: Request) => {
  const url = new URL(request.url);

  if (url.pathname === "/" && request.method === "GET") {
    await ensureInitialized();
    const cashBalance = await getNumberFromKv(["account", "balance"], STARTING_BANKROLL);
    const startingBalance = await getNumberFromKv(["account", "starting"], STARTING_BANKROLL);
    const positions = await getOpenPositions();
    const deployedCapital = positions.reduce(
      (sum, position) => sum + position.costBasis + position.fee,
      0,
    );
    const totalEquity = cashBalance + deployedCapital;
    const stats = await getStats();
    const winRate = stats.totalTrades > 0 ? (stats.wins / stats.totalTrades) * 100 : 0;

    return jsonResponse({
      account: {
        starting: startingBalance,
        cashBalance: round(cashBalance),
        deployedCapital: round(deployedCapital),
        totalEquity: round(totalEquity),
        returnDollars: round(totalEquity - startingBalance),
        returnPct: round(((totalEquity - startingBalance) / startingBalance) * 100, 2),
      },
      stats: {
        totalTrades: stats.totalTrades,
        wins: stats.wins,
        losses: stats.losses,
        winRate: round(winRate, 1),
        totalPnl: round(stats.totalPnl),
      },
      config: {
        startingBankroll: STARTING_BANKROLL,
        positionPct: POSITION_PCT,
        maxDeployedPct: MAX_DEPLOYED_PCT,
        feePct: FEE_PCT,
        minNetEdgeBps: MIN_NET_EDGE_BPS,
        minPrice: MIN_PRICE,
        cronSchedule: CRON_SCHEDULE,
      },
      openPositions: positions.map((position) => ({
        ...position,
        currentMtmIgnored: true,
      })),
    });
  }

  if (url.pathname === "/closed" && request.method === "GET") {
    const closedTrades: ClosedTrade[] = [];
    for await (
      const entry of kv.list<ClosedTrade>({ prefix: ["closed"] }, { reverse: true, limit: 200 })
    ) {
      closedTrades.push(entry.value);
    }
    return jsonResponse(closedTrades);
  }

  if (url.pathname === "/log" && request.method === "GET") {
    const logEntries: unknown[] = [];
    for await (const entry of kv.list({ prefix: ["log"] }, { reverse: true, limit: 200 })) {
      logEntries.push(entry.value);
    }
    return jsonResponse(logEntries);
  }

  if (url.pathname === "/trigger" && request.method === "POST") {
    await runCronTick();
    return new Response("Tick triggered\n");
  }

  if (url.pathname === "/reset" && request.method === "POST") {
    let keysDeleted = 0;
    for await (const entry of kv.list({ prefix: [] })) {
      await kv.delete(entry.key);
      keysDeleted++;
    }
    return new Response(`Reset: deleted ${keysDeleted} keys\n`);
  }

  return new Response("Not found\n", { status: 404 });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    headers: { "content-type": "application/json" },
  });
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
