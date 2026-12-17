/**
 * Cloudflare Worker: proxies requests to the NHL public APIs
 * (api.nhle.com stats and api-web.nhle.com live game data), which send
 * no CORS headers and so can't be called directly from a browser hosted
 * on GitHub Pages. /api/players and /api/season mirror the logic in
 * app.py, used for local development instead (app.py has no /api/live —
 * the site falls back to stats-only totals without it).
 *
 * Deploy: paste this file's contents into the Worker in the Cloudflare
 * dashboard (Workers & Pages > your worker > Edit code) and deploy, then
 * make sure common.js's WORKER_URL points at its *.workers.dev address.
 */

const NHL_API_BASE = "https://api.nhle.com/stats/rest/en/skater/summary";
const NHL_WEB_BASE = "https://api-web.nhle.com/v1";

// Maps the sort keys the frontend sends to the NHL API's property names.
const SORT_FIELDS = {
  player: "skaterFullName",
  team: "teamAbbrevs",
  pos: "positionCode",
  gp: "gamesPlayed",
  g: "goals",
  a: "assists",
  p: "points",
  plusMinus: "plusMinus",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

// How long Cloudflare's edge cache (caches.default) may serve a response
// without re-checking the NHL API. A past season never changes, so an
// hour is fine there; the season in progress gets a much shorter window
// so finished games show up promptly.
const PLAYERS_CACHE_TTL = 3600; // 1 hour — completed seasons
const CURRENT_PLAYERS_CACHE_TTL = 300; // 5 minutes — the season being played
const SEASON_CACHE_TTL = 21600; // 6 hours — the "current season" boundary only flips a couple of times a year
const LIVE_CACHE_TTL = 60; // seconds — /api/live, i.e. in-progress games
const GAMES_CACHE_TTL = 30; // seconds — /api/scores and /api/boxscore, the Games page's live feeds

// Game states (api-web.nhle.com) for games that have started — only these
// have player stats worth fetching.
const STARTED_GAME_STATES = new Set(["LIVE", "CRIT", "FINAL", "OFF"]);
const FINISHED_GAME_STATES = new Set(["FINAL", "OFF"]);
const REGULAR_SEASON = 2;

function jsonResponse(payload, status = 200, cacheSeconds = 0) {
  const headers = { "Content-Type": "application/json", ...CORS_HEADERS };
  if (cacheSeconds > 0) headers["Cache-Control"] = `public, max-age=${cacheSeconds}`;
  return new Response(JSON.stringify(payload), { status, headers });
}

// NHL seasons run roughly Oct-June. Returns the most recently completed
// season as an 8-digit id, e.g. "20252026".
function lastCompletedSeasonId() {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1; // 1-12
  const [start, end] = month >= 7 ? [year - 1, year] : [year - 2, year - 1];
  return `${start}${end}`;
}

// Since December 2026 the NHL's stats API only answers the query shapes
// NHL.com itself sends, and says "400 Unsupported request (<WHAT>)" to
// anything else. What it takes (checked 2026-12-17):
//   - a season only as a range, in this order:
//     `gameTypeId=2 and seasonId<=S and seasonId>=S` (not `seasonId=S`);
//   - every one of isAggregate, isGame, sort, start, limit, factCayenneExp;
//   - at least two sort clauses, and not on skaterFullName/lastName;
//   - no `points<=N`, and no gameDate clause alongside a season;
//   - "games before a date" only as NHL.com's date-range report:
//     isAggregate=true&isGame=true with
//     `gameDate<="<last day> 23:59:59" and gameDate>="<first day>" and gameTypeId=2`
//     — per-player totals over the range, which match the season report
//     exactly once the range covers the whole season so far.
const NHL_PAGE_SIZE = 100; // the API's cap on rows per request

function seasonClause(season) {
  return `gameTypeId=2 and seasonId<=${season} and seasonId>=${season}`;
}

// Totals from every regular-season game before `before` (YYYY-MM-DD): the
// date-range report from July 1 of the season's first year (well before
// any opener) to the day before.
function beforeClause(season, before) {
  const lastDay = new Date(Date.parse(`${before}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return `gameDate<="${lastDay} 23:59:59" and gameDate>="${String(season).slice(0, 4)}-07-01" and gameTypeId=2`;
}

// One page straight from the NHL. A refused request throws (so it's a 502
// and never cached) — it used to come back as an empty roster with a 200,
// which the site scored as everyone having 0 points.
async function fetchNhlPage({ cayenneExp, aggregate, sortClauses, start, limit }) {
  const params = new URLSearchParams({
    isAggregate: aggregate ? "true" : "false",
    isGame: aggregate ? "true" : "false",
    sort: JSON.stringify(sortClauses),
    start: String(start),
    limit: String(limit),
    factCayenneExp: "gamesPlayed>=1",
    cayenneExp,
  });
  const res = await fetch(`${NHL_API_BASE}?${params}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(body.data)) {
    throw new Error(`stats API returned ${res.status}${body.message ? ` (${body.message})` : ""}`);
  }
  return { data: body.data, total: body.total || 0 };
}

const byPoints = [
  { property: "points", direction: "DESC" },
  { property: "gamesPlayed", direction: "ASC" },
  { property: "playerId", direction: "ASC" },
];

// Every row of a report, a page at a time, deduplicated by player.
async function fetchAllRows(cayenneExp, aggregate) {
  const page = (start) => fetchNhlPage({ cayenneExp, aggregate, sortClauses: byPoints, start, limit: NHL_PAGE_SIZE });
  const first = await page(0);
  const starts = [];
  for (let s = NHL_PAGE_SIZE; s < first.total; s += NHL_PAGE_SIZE) starts.push(s);
  const rest = await Promise.all(starts.map(page));
  const rows = [...new Map([first, ...rest].flatMap((b) => b.data).map((p) => [p.playerId, p])).values()];
  if (rows.length !== first.total) throw new Error(`stats API returned ${rows.length} of ${first.total} players`);
  return rows;
}

// Season totals from games before `before`. The date-range report has no
// team column, which the site needs (telling same-named players apart, team
// logos), so each player's teams are taken from the season report. About 18
// NHL requests, under Cloudflare's 50 a request; the site asks for the result
// in nine pages at once, so one computation per (season, date) is shared
// between them for as long as the edge cache would keep a page.
const beforeTotals = new Map(); // "season|before" -> { at, rows: Promise }
async function totalsBefore(season, before) {
  const key = `${season}|${before}`;
  const kept = beforeTotals.get(key);
  if (kept && Date.now() - kept.at < CURRENT_PLAYERS_CACHE_TTL * 1000) return kept.rows;
  const rows = Promise.all([
    fetchAllRows(beforeClause(season, before), true),
    fetchAllRows(seasonClause(season), false),
  ]).then(([totals, seasonRows]) => {
    const teams = new Map(seasonRows.map((p) => [p.playerId, p.teamAbbrevs]));
    return totals.map((p) => ({ ...p, teamAbbrevs: teams.get(p.playerId) || "" }));
  });
  beforeTotals.set(key, { at: Date.now(), rows });
  rows.catch(() => beforeTotals.delete(key)); // a failure isn't remembered
  if (beforeTotals.size > 20) beforeTotals.delete(beforeTotals.keys().next().value);
  return rows;
}

async function fetchPlayers({ season, limit, start, search, maxPoints, before, sortProp, sortDir }) {
  let cayenneExp = seasonClause(season);
  if (search && !before) {
    // Strip quotes/backslashes so user input can't break out of the
    // NHL API's cayenneExp query string.
    const safeSearch = search.replace(/["\\]/g, "");
    cayenneExp += ` and skaterFullName likeIgnoreCase "%${safeSearch}%"`;
  }
  const sortProperty = SORT_FIELDS[sortProp] || "points";
  const sortDirection = sortDir === "ASC" ? "ASC" : "DESC";

  // What the NHL sorts and filters itself: one page through.
  // A key no two players share comes last, so the pages a client asks for
  // one at a time can never overlap or leave gaps.
  if (!before && sortProperty !== "skaterFullName" && maxPoints === null) {
    const sortClauses = [{ property: sortProperty, direction: sortDirection }];
    if (sortProperty !== "points") sortClauses.push({ property: "points", direction: "DESC" });
    sortClauses.push({ property: "playerId", direction: "ASC" });
    return fetchNhlPage({ cayenneExp, aggregate: false, sortClauses, start, limit });
  }

  // Anything else — totals before a date, a name sort, a points cap — is
  // worked out here from every matching row (about nine pages a season).
  let rows = before ? await totalsBefore(season, before) : await fetchAllRows(cayenneExp, false);
  if (maxPoints !== null) rows = rows.filter((p) => p.points <= maxPoints);
  rows = rows.slice();
  const dir = sortDirection === "ASC" ? 1 : -1;
  const key = (p) => p[sortProperty];
  rows.sort((a, b) => {
    const x = key(a), y = key(b);
    const primary = typeof x === "string" || typeof y === "string"
      ? String(x ?? "").localeCompare(String(y ?? ""))
      : (x ?? 0) - (y ?? 0);
    return dir * primary || b.points - a.points || a.playerId - b.playerId;
  });
  return { data: rows.slice(start, start + limit), total: rows.length };
}

async function handlePlayers(url) {
  const p = url.searchParams;
  const season = p.get("season") || lastCompletedSeasonId();
  const limit = parseInt(p.get("limit") || "50", 10);
  const start = parseInt(p.get("start") || "0", 10);
  const search = p.get("search") || "";
  const sortProp = p.get("sort") || "p";
  const sortDir = p.get("dir") || "DESC";

  let maxPoints = null;
  const maxPointsRaw = p.get("maxPoints");
  if (maxPointsRaw !== null && maxPointsRaw !== "") {
    maxPoints = parseInt(maxPointsRaw, 10);
    if (Number.isNaN(maxPoints)) {
      return jsonResponse({ error: "maxPoints must be an integer" }, 400);
    }
  }

  const before = p.get("before") || null;
  if (before !== null && !/^\d{4}-\d{2}-\d{2}$/.test(before)) {
    return jsonResponse({ error: "before must be a YYYY-MM-DD date" }, 400);
  }

  const cacheSeconds = season > lastCompletedSeasonId() ? CURRENT_PLAYERS_CACHE_TTL : PLAYERS_CACHE_TTL;

  try {
    const data = await fetchPlayers({ season, limit, start, search, maxPoints, before, sortProp, sortDir });
    return jsonResponse({
      season,
      players: data.data,
      total: data.total,
      start,
      limit,
    }, 200, cacheSeconds);
  } catch (err) {
    return jsonResponse({ error: `Failed to reach NHL API: ${err.message}` }, 502);
  }
}

// GETs a JSON document from api-web.nhle.com, cached at Cloudflare's edge
// for `cacheTtl` seconds (per URL) so many visitors polling at once only
// cost one NHL request each window.
async function fetchWebJson(path, cacheTtl) {
  const res = await fetch(`${NHL_WEB_BASE}${path}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

// Live points from the NHL's current game date plus the previous date
// that had games — covering both tonight's games and last night's (which
// the stats API can take a while to include). Shape:
//   { season, from, dates, games: [...], players: [{ playerId, name,
//     team, goals, assists, points, gamesPlayed,
//     byDate: { "YYYY-MM-DD": { goals, assists, points } } }] }
// byDate is the same totals split by game date, so the Standings page's
// "Tonight" column can tell one night's points from another's.
// The site pairs it with /api/players?before=<from>, so nothing is
// counted twice.
async function handleLive() {
  const now = await fetchWebJson("/score/now", LIVE_CACHE_TTL);
  const dates = [...new Set([now.prevDate, now.currentDate].filter(Boolean))].sort();
  const days = await Promise.all(dates.map((date) =>
    date === now.currentDate ? now : fetchWebJson(`/score/${date}`, LIVE_CACHE_TTL)
  ));

  const games = days
    .flatMap((day) => day.games || [])
    .filter((g) => g.gameType === REGULAR_SEASON && dates.includes(g.gameDate));
  const started = games.filter((g) => STARTED_GAME_STATES.has(g.gameState));

  const boxscores = await Promise.all(started.map((g) =>
    fetchWebJson(`/gamecenter/${g.id}/boxscore`, FINISHED_GAME_STATES.has(g.gameState) ? 600 : 15)
      .then((box) => ({ game: g, box }))
      .catch(() => null) // one bad game shouldn't sink the rest
  ));

  const players = new Map();
  boxscores.filter(Boolean).forEach(({ game, box }) => {
    ["awayTeam", "homeTeam"].forEach((side) => {
      const teamAbbrev = box[side] && box[side].abbrev;
      const stats = (box.playerByGameStats || {})[side] || {};
      [...(stats.forwards || []), ...(stats.defense || [])].forEach((p) => {
        const entry = players.get(p.playerId) || {
          playerId: p.playerId,
          name: p.name && p.name.default,
          team: teamAbbrev,
          goals: 0,
          assists: 0,
          points: 0,
          gamesPlayed: 0,
          byDate: {},
        };
        const goals = p.goals || 0;
        const assists = p.assists || 0;
        entry.goals += goals;
        entry.assists += assists;
        entry.points += goals + assists;
        entry.gamesPlayed += 1;
        entry.team = teamAbbrev || entry.team;
        // Present from the moment a game starts (even at 0 points), which
        // is how the site knows a night's games are underway.
        const day = entry.byDate[game.gameDate] || (entry.byDate[game.gameDate] = { goals: 0, assists: 0, points: 0 });
        day.goals += goals;
        day.assists += assists;
        day.points += goals + assists;
        players.set(p.playerId, entry);
      });
    });
  });

  return jsonResponse({
    season: games.length ? String(games[0].season) : null,
    from: dates[0] || null,
    dates,
    games: games.map((g) => ({
      id: g.id,
      date: g.gameDate,
      state: g.gameState,
      away: g.awayTeam && g.awayTeam.abbrev,
      home: g.homeTeam && g.homeTeam.abbrev,
      awayScore: g.awayTeam && g.awayTeam.score,
      homeScore: g.homeTeam && g.homeTeam.score,
      // Lets the site skip polling until the next game actually starts.
      startTimeUTC: g.startTimeUTC,
    })),
    players: [...players.values()],
  }, 200, LIVE_CACHE_TTL);
}

// The Games page's feeds, passed through as-is: a date's scoreboard and one
// game's box score. The date/id are interpolated into the NHL URL path, so
// they're strictly validated rather than trusted. A bad or unknown one
// surfaces as the same 502 as any other failed NHL request (see fetch below).
async function handleScores(url) {
  const date = url.searchParams.get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return jsonResponse({ error: "date must be YYYY-MM-DD" }, 400);
  return jsonResponse(await fetchWebJson(`/score/${date}`, GAMES_CACHE_TTL), 200, GAMES_CACHE_TTL);
}

async function handleBoxscore(url) {
  const id = url.searchParams.get("id") || "";
  if (!/^\d{1,12}$/.test(id)) return jsonResponse({ error: "id must be a numeric game id" }, 400);
  return jsonResponse(await fetchWebJson(`/gamecenter/${id}/boxscore`, GAMES_CACHE_TTL), 200, GAMES_CACHE_TTL);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const isCacheableRoute = ["/api/players", "/api/season", "/api/live", "/api/scores", "/api/boxscore"].includes(url.pathname);

    // Cloudflare's edge cache: keyed on the full request (method + URL),
    // so each distinct combination of query params is cached separately.
    // Only takes effect once actually deployed to Cloudflare's network.
    if (request.method === "GET" && isCacheableRoute) {
      const cache = caches.default;
      const cached = await cache.match(request);
      if (cached) return cached;
    }

    let response;
    try {
      if (url.pathname === "/api/players") {
        response = await handlePlayers(url);
      } else if (url.pathname === "/api/season") {
        response = jsonResponse({ season: lastCompletedSeasonId() }, 200, SEASON_CACHE_TTL);
      } else if (url.pathname === "/api/live") {
        response = await handleLive();
      } else if (url.pathname === "/api/scores") {
        response = await handleScores(url);
      } else if (url.pathname === "/api/boxscore") {
        response = await handleBoxscore(url);
      } else {
        response = jsonResponse({ error: "Not found" }, 404);
      }
    } catch (err) {
      response = jsonResponse({ error: `Failed to reach NHL API: ${err.message}` }, 502);
    }

    if (request.method === "GET" && isCacheableRoute && response.status === 200) {
      ctx.waitUntil(caches.default.put(request, response.clone()));
    }
    return response;
  },
};
