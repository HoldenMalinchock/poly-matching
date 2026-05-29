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
const MIN_VOL_1WK = 1000;                // $1k weekly volume for liquidity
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

async function getNum(key: Deno.KvKey, fallback: number): Promise<number> {
  const v = await kv.get<number>(key);
  return v.value ?? fallback;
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
  const out: Position[] = [];
  for await (const entry of kv.list<Position>({ prefix: ["positions"] })) {
    out.push(entry.value);
  }
  return out;
}

async function getStats() {
  const [trades, wins, losses, pnl] = await Promise.all([
    getNum(["stats", "totalTrades"], 0),
    getNum(["stats", "wins"], 0),
    getNum(["stats", "losses"], 0),
    getNum(["stats", "totalPnl"], 0),
  ]);
  return { totalTrades: trades, wins, losses, totalPnl: pnl };
}

async function ensureInitialized(): Promise<void> {
  const bal = await kv.get<number>(["account", "balance"]);
  if (bal.value !== null) return;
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
    const cur = await kv.get<number>(["account", "balance"]);
    const next = (cur.value ?? STARTING_BANKROLL) + delta;
    const res = await kv.atomic().check(cur).set(["account", "balance"], next).commit();
    if (res.ok) {
      await log("balance", `${reason}: ${delta >= 0 ? "+" : ""}$${delta.toFixed(2)} → balance $${next.toFixed(2)}`);
      return next;
    }
  }
  throw new Error("Failed to update balance after retries");
}

// ============ Polymarket helpers ============
function safeParse<T>(s: string | undefined): T | null {
  if (!s) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}

async function fetchActiveEvents(): Promise<EventRaw[]> {
  const all: EventRaw[] = [];
  let offset = 0;
  const limit = 100;
  while (all.length < EVENTS_TO_SCAN) {
    const url = `${GAMMA_API}/events?active=true&closed=false&limit=${limit}&offset=${offset}&order=volume24hr&ascending=false`;
    const res = await fetch(url);
    if (!res.ok) break;
    const batch: EventRaw[] = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
    await new Promise((r) => setTimeout(r, 30));
  }
  return all;
}

async function fetchMarketByCondition(conditionId: string): Promise<MarketRaw | null> {
  // The gamma /markets endpoint filters by active/closed state. To find a market
  // regardless of state we query both buckets and prefer the closed one if present
  // (means it's resolved).
  const [closed, active] = await Promise.all([
    fetch(`${GAMMA_API}/markets?condition_ids=${conditionId}&closed=true`).then((r) => r.ok ? r.json() : []),
    fetch(`${GAMMA_API}/markets?condition_ids=${conditionId}&closed=false`).then((r) => r.ok ? r.json() : []),
  ]);
  if (Array.isArray(closed) && closed.length > 0) return closed[0];
  if (Array.isArray(active) && active.length > 0) return active[0];
  return null;
}

function evaluateMarket(m: MarketRaw): Opportunity | null {
  if (!m.acceptingOrders || m.closed) return null;
  if (!m.endDate) return null;
  const daysToEnd = (new Date(m.endDate).getTime() - Date.now()) / 86400000;
  if (daysToEnd <= 0 || daysToEnd > MAX_DAYS_TO_END) return null;

  const vol1wk = m.volume1wkClob ?? m.volume1wk ?? 0;
  if (vol1wk < MIN_VOL_1WK) return null;

  const outcomes = safeParse<string[]>(m.outcomes);
  const prices = safeParse<string[]>(m.outcomePrices);
  const tokenIds = safeParse<string[]>(m.clobTokenIds);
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
    question: m.question,
    conditionId: m.conditionId,
    tokenId,
    side,
    price,
    netEdgeBps,
    endDate: m.endDate.slice(0, 10),
    daysToEnd,
    vol1wk,
  };
}

async function findOpportunities(): Promise<Opportunity[]> {
  const events = await fetchActiveEvents();
  const opps: Opportunity[] = [];
  for (const ev of events) {
    if (!ev.markets) continue;
    for (const m of ev.markets) {
      const op = evaluateMarket(m);
      if (op) opps.push(op);
    }
  }
  // Rank by edge-per-time
  opps.sort((a, b) => (b.netEdgeBps / Math.sqrt(b.daysToEnd)) - (a.netEdgeBps / Math.sqrt(a.daysToEnd)));
  return opps;
}

// ============ Settlement ============
async function settleResolved(): Promise<void> {
  const positions = await getOpenPositions();
  if (positions.length === 0) return;

  await log("settle.start", `Checking ${positions.length} open positions for resolution`);

  for (const p of positions) {
    try {
      const m = await fetchMarketByCondition(p.conditionId);
      if (!m) continue;

      // Resolution detection: market closed + outcomePrices are 1/0 or 0/1
      if (!m.closed) continue;
      const prices = safeParse<string[]>(m.outcomePrices);
      if (!prices || prices.length !== 2) continue;
      const yesPrice = parseFloat(prices[0]);
      const noPrice = parseFloat(prices[1]);
      const yesWon = yesPrice >= 0.99;
      const noWon = noPrice >= 0.99;
      if (!yesWon && !noWon) continue; // ambiguous / not yet settled

      const outcome: "YES" | "NO" = yesWon ? "YES" : "NO";
      const payout = p.side === outcome ? p.shares : 0;
      const pnl = payout - p.costBasis - p.fee;
      const won = pnl > 0;

      const closed: ClosedTrade = {
        ...p,
        closedAt: new Date().toISOString(),
        outcome,
        payout,
        pnl,
        won,
      };

      const closedKey: Deno.KvKey = ["closed", Date.now(), p.conditionId];
      await kv.atomic()
        .delete(["positions", p.conditionId])
        .set(closedKey, closed)
        .commit();

      await adjustBalance(payout, `SETTLE ${p.side} "${p.question.slice(0, 50)}" → ${outcome} | ${won ? "WIN" : "LOSS"} pnl=$${pnl.toFixed(2)}`);

      const [trades, wins, losses, totalPnl] = await Promise.all([
        kv.get<number>(["stats", "totalTrades"]),
        kv.get<number>(["stats", "wins"]),
        kv.get<number>(["stats", "losses"]),
        kv.get<number>(["stats", "totalPnl"]),
      ]);
      await kv.atomic()
        .set(["stats", "totalTrades"], (trades.value ?? 0) + 1)
        .set(["stats", "wins"], (wins.value ?? 0) + (won ? 1 : 0))
        .set(["stats", "losses"], (losses.value ?? 0) + (won ? 0 : 1))
        .set(["stats", "totalPnl"], (totalPnl.value ?? 0) + pnl)
        .commit();
    } catch (e) {
      await log("settle.error", `Failed to settle ${p.conditionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ============ Open new positions ============
async function openNewPositions(): Promise<void> {
  let balance = await getNum(["account", "balance"], STARTING_BANKROLL);
  const open = await getOpenPositions();
  const deployed = open.reduce((s, p) => s + p.costBasis + p.fee, 0);
  const equity = balance + deployed;
  const deploymentRoom = equity * MAX_DEPLOYED_PCT - deployed;

  if (deploymentRoom < MIN_TRADE) {
    await log("open.skip", `Deployment cap reached: deployed=$${deployed.toFixed(2)} of $${(equity * MAX_DEPLOYED_PCT).toFixed(2)} cap`);
    return;
  }
  if (balance < MIN_TRADE) {
    await log("open.skip", `Cash balance $${balance.toFixed(2)} < min trade $${MIN_TRADE}`);
    return;
  }

  const opps = await findOpportunities();
  await log("scan", `Found ${opps.length} arb candidates`);

  const openConditionIds = new Set(open.map((p) => p.conditionId));
  let opened = 0;
  let roomLeft = deploymentRoom;

  for (const o of opps) {
    if (opened >= TOP_N_PER_RUN) break;
    if (openConditionIds.has(o.conditionId)) continue;
    if (balance < MIN_TRADE || roomLeft < MIN_TRADE) break;

    const target = equity * POSITION_PCT;
    const allocation = Math.max(MIN_TRADE, Math.min(target, balance, roomLeft));
    if (allocation < MIN_TRADE) continue;

    const fee = allocation * FEE_PCT;
    const costBasis = allocation - fee;
    const shares = costBasis / o.price;

    const position: Position = {
      conditionId: o.conditionId,
      tokenId: o.tokenId,
      question: o.question,
      side: o.side,
      shares,
      entryPrice: o.price,
      costBasis,
      fee,
      endDate: o.endDate,
      openedAt: new Date().toISOString(),
    };

    await kv.set(["positions", o.conditionId], position);
    balance = await adjustBalance(
      -allocation,
      `BUY ${o.side} ${shares.toFixed(2)}sh @ ${o.price.toFixed(3)} ($${allocation.toFixed(2)}) | "${o.question.slice(0, 50)}"`,
    );
    roomLeft -= allocation;
    opened++;
  }

  await log("open.done", `Opened ${opened} new positions this tick`);
}

// ============ Cron tick ============
async function tick(): Promise<void> {
  try {
    await ensureInitialized();
    await log("tick", `Cron fired`);
    await settleResolved();
    await openNewPositions();
  } catch (e) {
    await log("tick.error", `Tick failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

Deno.cron("polymarket-arb-paper", CRON_SCHEDULE, tick);

// ============ HTTP dashboard ============
Deno.serve(async (req: Request) => {
  const url = new URL(req.url);

  if (url.pathname === "/" && req.method === "GET") {
    await ensureInitialized();
    const balance = await getNum(["account", "balance"], STARTING_BANKROLL);
    const starting = await getNum(["account", "starting"], STARTING_BANKROLL);
    const positions = await getOpenPositions();
    const deployed = positions.reduce((s, p) => s + p.costBasis + p.fee, 0);
    const equity = balance + deployed;
    const stats = await getStats();
    const winRate = stats.totalTrades > 0 ? (stats.wins / stats.totalTrades) * 100 : 0;

    return json({
      account: {
        starting,
        cashBalance: round(balance),
        deployedCapital: round(deployed),
        totalEquity: round(equity),
        returnDollars: round(equity - starting),
        returnPct: round(((equity - starting) / starting) * 100, 2),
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
      openPositions: positions.map((p) => ({
        ...p,
        currentMtmIgnored: true,
      })),
    });
  }

  if (url.pathname === "/closed" && req.method === "GET") {
    const trades: ClosedTrade[] = [];
    for await (const entry of kv.list<ClosedTrade>({ prefix: ["closed"] }, { reverse: true, limit: 200 })) {
      trades.push(entry.value);
    }
    return json(trades);
  }

  if (url.pathname === "/log" && req.method === "GET") {
    const logs: unknown[] = [];
    for await (const entry of kv.list({ prefix: ["log"] }, { reverse: true, limit: 200 })) {
      logs.push(entry.value);
    }
    return json(logs);
  }

  if (url.pathname === "/trigger" && req.method === "POST") {
    await tick();
    return new Response("Tick triggered\n");
  }

  if (url.pathname === "/reset" && req.method === "POST") {
    let n = 0;
    for await (const entry of kv.list({ prefix: [] })) {
      await kv.delete(entry.key);
      n++;
    }
    return new Response(`Reset: deleted ${n} keys\n`);
  }

  return new Response("Not found\n", { status: 404 });
});

function json(body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    headers: { "content-type": "application/json" },
  });
}
function round(n: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}
