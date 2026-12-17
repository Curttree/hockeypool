// Every skater the NHL's stats API returns for a season, or for a season's
// games before a date. The API answers at most 100 rows a request, so this
// walks the pages — sorted by points, games played, then playerId (a unique
// key, so the pages tile exactly) — and refuses a result that isn't the
// whole set. Built-in fetch only.
//
// Since December 2026 the API only takes NHL.com's own query shapes (see
// fetchPlayers in worker.js for what it accepts); seasonQuery and
// beforeQuery build the two this needs.
const STATS_URL = "https://api.nhle.com/stats/rest/en/skater/summary";
const PAGE_SIZE = 100;
const SORT = [
  { property: "points", direction: "DESC" },
  { property: "gamesPlayed", direction: "ASC" },
  { property: "playerId", direction: "ASC" },
];

export function seasonQuery(season) {
  return { isAggregate: "false", isGame: "false", cayenneExp: `gameTypeId=2 and seasonId<=${season} and seasonId>=${season}` };
}

// Totals from the season's regular-season games before `date` (YYYY-MM-DD):
// NHL.com's date-range report, from July 1 of the season's first year to the
// day before.
export function beforeQuery(season, date) {
  const lastDay = new Date(Date.parse(`${date}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return {
    isAggregate: "true",
    isGame: "true",
    cayenneExp: `gameDate<="${lastDay} 23:59:59" and gameDate>="${String(season).slice(0, 4)}-07-01" and gameTypeId=2`,
  };
}

export async function fetchAllSkaters(params) {
  const page = async (start) => {
    const query = new URLSearchParams({
      sort: JSON.stringify(SORT),
      factCayenneExp: "gamesPlayed>=1",
      ...params,
      start: String(start),
      limit: String(PAGE_SIZE),
    });
    const res = await fetch(`${STATS_URL}?${query}`, { headers: { "User-Agent": "Mozilla/5.0" } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(body.data)) {
      throw new Error(`NHL stats API returned ${res.status}${body.message ? ` (${body.message})` : ""}`);
    }
    return body;
  };
  const first = await page(0);
  const total = first.total ?? first.data.length;
  const starts = [];
  for (let start = PAGE_SIZE; start < total; start += PAGE_SIZE) starts.push(start);
  const rest = await Promise.all(starts.map(page));
  const rows = [first, ...rest].flatMap((body) => body.data);
  const unique = new Map(rows.map((p) => [p.playerId, p]));
  if (unique.size !== total) throw new Error(`Partial response: ${unique.size} skaters of ${total}`);
  return { total, rows: [...unique.values()] };
}
