const API_BASE = "https://data-api.polymarket.com";

interface LeaderboardUser {
  rank: string;
  proxyWallet: string;
  userName: string;
  vol: number;
  pnl: number;
  profileImage: string;
}

interface UserStats {
  wallet: string;
  userName: string;
  winPercentage: number;
  wins: number;
  totalTrades: number;
  pnl: number;
}

async function fetchClosedPositions(wallet: string): Promise<{ wins: number; total: number }> {
  try {
    let wins = 0;
    let total = 0;
    let offset = 0;
    const limit = 50;
    let hasMore = true;

    while (hasMore) {
      const response = await fetch(
        `${API_BASE}/closed-positions?user=${wallet}&limit=${limit}&offset=${offset}`
      );

      if (!response.ok) break;

      const positions: Array<{ realizedPnl: number }> = await response.json();

      if (!Array.isArray(positions) || positions.length === 0) {
        hasMore = false;
        break;
      }

      wins += positions.filter((p) => p.realizedPnl > 0).length;
      total += positions.length;

      if (positions.length < limit) {
        hasMore = false;
      }

      offset += limit;
    }

    return { wins, total };
  } catch {
    return { wins: 0, total: 0 };
  }
}

async function getTopUsersByWinPercentage(): Promise<void> {
  try {
    console.log("Fetching leaderboard and calculating win percentages...\n");

    // Fetch top users from leaderboard to get enough users for calculating win %
    const response = await fetch(
      `${API_BASE}/v1/leaderboard?limit=30&orderBy=PNL`
    );

    if (!response.ok) {
      throw new Error(`API returned ${response.status}`);
    }

    const leaderboardUsers: LeaderboardUser[] = await response.json();

    if (!Array.isArray(leaderboardUsers) || leaderboardUsers.length === 0) {
      console.error("No leaderboard data found");
      return;
    }

    console.log(`Analyzing ${leaderboardUsers.length} users...\n`);

    const userStats: UserStats[] = [];

    // Fetch win data for each user
    for (const user of leaderboardUsers) {
      const { wins, total } = await fetchClosedPositions(user.proxyWallet);

      if (total > 0) {
        userStats.push({
          wallet: user.proxyWallet,
          userName: user.userName || user.proxyWallet.slice(0, 10),
          winPercentage: (wins / total) * 100,
          wins,
          totalTrades: total,
          pnl: user.pnl,
        });
      }

      // Small delay to avoid rate limiting
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Sort by win percentage descending
    userStats.sort((a, b) => b.winPercentage - a.winPercentage);

    const top10 = userStats.slice(0, 10);

    console.log("Top 10 Users by Monthly Win %\n");
    console.log("─".repeat(90));
    console.log(
      `${"Rank".padEnd(6)} | ${"User".padEnd(25)} | ${"Win %".padEnd(10)} | ${"Wins".padEnd(8)} | ${"Trades".padEnd(8)} | PNL`
    );
    console.log("─".repeat(90));

    top10.forEach((user: UserStats, index: number) => {
      const rank = (index + 1).toString().padEnd(6);
      const name = user.userName.padEnd(25).slice(0, 25);
      const winPct = user.winPercentage.toFixed(2) + "%";
      const wins = user.wins.toString().padEnd(8);
      const trades = user.totalTrades.toString().padEnd(8);
      const pnl = `$${user.pnl.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

      console.log(`${rank} | ${name} | ${winPct.padEnd(10)} | ${wins} | ${trades} | ${pnl}`);
    });

    console.log("─".repeat(90));
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : String(error));
  }
}

getTopUsersByWinPercentage();
