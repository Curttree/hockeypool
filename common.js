// Shared across pages: which backend to call, and fetching/caching a
// full-season skater roster (used by both the Player Selector's "Fill to
// 20" and the Standings page's score calculation).

// ---- Load timing -----------------------------------------------------------
// Marks the stages of a page load (performance.mark, so they show up in the
// browser's Performance panel too), each as milliseconds since navigation
// start. Add ?timing to any page's URL to also log them to the console as
// they happen; either way `loadTimings()` lists them all.
const LOG_TIMINGS = new URLSearchParams(location.search).has("timing");

function markTiming(label) {
  try {
    performance.mark(label);
  } catch {
    // no Performance API — timings just aren't recorded
  }
  if (LOG_TIMINGS) console.info(`[timing] ${label}: ${Math.round(performance.now())} ms`);
}

function loadTimings() {
  return performance.getEntriesByType("mark").map((m) => `${m.name}: ${Math.round(m.startTime)} ms`);
}

markTiming("common.js:start");

// Fill this in with your deployed Cloudflare Worker's *.workers.dev URL
// (see worker.js) after publishing to GitHub Pages. Localhost keeps using
// the relative /api paths served by app.py.
const WORKER_URL = "https://hockeypool-proxy.curttremblay.workers.dev";
const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
const API_BASE = isLocal ? "" : WORKER_URL;

// In-memory + sessionStorage cache for full-season rosters, so repeated
// fetches (or a page reload within the same tab) don't re-download
// the whole roster every time within a short window. Kept short so an
// in-progress season's standings feel current.
const ROSTER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
// A roster that includes live game data (see fetchLive) goes stale much
// faster — goals happen by the minute. Two minutes keeps Worker requests
// modest (see worker.js) while still feeling live.
const LIVE_ROSTER_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const ROSTER_CACHE_KEY_PREFIX = "nhl-points-roster-cache:";
const rosterCache = new Map(); // season -> { expiresAt, players }

function getCachedRoster(season) {
  let entry = rosterCache.get(season);
  if (!entry) {
    try {
      const raw = sessionStorage.getItem(ROSTER_CACHE_KEY_PREFIX + season);
      if (raw) entry = JSON.parse(raw);
    } catch {
      // ignore (storage disabled/corrupt)
    }
  }
  if (entry && entry.expiresAt > Date.now() && Array.isArray(entry.players)) {
    rosterCache.set(season, entry);
    return entry.players;
  }
  return null;
}

function setCachedRoster(season, players, ttlMs = ROSTER_CACHE_TTL_MS) {
  const entry = { expiresAt: Date.now() + ttlMs, players };
  rosterCache.set(season, entry);
  try {
    sessionStorage.setItem(ROSTER_CACHE_KEY_PREFIX + season, JSON.stringify(entry));
  } catch {
    // ignore (storage full/disabled)
  }
}

// Live points from in-progress and just-finished games (worker.js's
// /api/live): per-player goals/assists for the NHL's current game date
// and the previous one that had games, plus `from` (the earliest of
// those dates). The stats API only includes games after they end — and
// can lag behind even then — so season totals are fetched from before
// `from` and these are added on top, never counting a game twice.
// Returns null if the backend has no /api/live (app.py locally, or a
// Worker that hasn't been redeployed yet) — callers then fall back to
// stats-only totals. Shared for a few seconds so fetching two seasons at
// once doesn't make two requests.
//
// If a request fails (a Cloudflare limit, a network blip), the last good
// response is reused instead — otherwise tonight's live points would
// briefly vanish from everyone's totals and pop back a refresh later.
// Kept in sessionStorage too, so a reload mid-blip doesn't lose it; only
// reused for LIVE_FALLBACK_MAX_AGE_MS, after which stats-only totals are
// the safer bet.
const LIVE_FALLBACK_KEY = "nhl-points-last-live";
const LIVE_FALLBACK_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

function saveLastLive(data) {
  try {
    sessionStorage.setItem(LIVE_FALLBACK_KEY, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // ignore (storage full/disabled)
  }
}

function loadLastLive() {
  try {
    const raw = sessionStorage.getItem(LIVE_FALLBACK_KEY);
    if (!raw) return null;
    const { savedAt, data } = JSON.parse(raw);
    return Date.now() - savedAt < LIVE_FALLBACK_MAX_AGE_MS ? data : null;
  } catch {
    return null;
  }
}

let liveRequest = null;
let liveRequestAt = 0;
function fetchLive() {
  if (!liveRequest || Date.now() - liveRequestAt > 10 * 1000) {
    liveRequestAt = Date.now();
    markTiming("live:request");
    liveRequest = fetch(`${API_BASE}/api/live`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => (data && data.from && Array.isArray(data.players) ? data : null))
      .catch(() => null)
      .then((data) => {
        markTiming(data ? "live:response" : "live:failed");
        if (data) {
          saveLastLive(data);
          rememberLiveWindow(data);
          return data;
        }
        const last = loadLastLive();
        // Flagged so liveRefreshMs retries soon rather than trusting an
        // old schedule to decide when to check again.
        return last ? { ...last, reused: true } : null;
      });
  }
  return liveRequest;
}

// How long live data can be reused before anything could have changed —
// i.e. how long until the site needs to ask /api/live again:
//   - a game is on (or warming up, or past its start time): every
//     LIVE_ROSTER_CACHE_TTL_MS
//   - nothing on yet: until shortly before the next scheduled start
//   - nothing on at all (all final, off days, offseason): hourly, which
//     also picks up the next day's schedule once the NHL posts it
// Never longer than LIVE_IDLE_MAX_MS, never shorter than the live rate.
const LIVE_IDLE_MAX_MS = 60 * 60 * 1000; // 1 hour
const LIVE_PREGAME_LEAD_MS = 2 * 60 * 1000; // start checking 2 minutes early
const ACTIVE_GAME_STATES = new Set(["PRE", "LIVE", "CRIT"]);

function liveRefreshMs(live) {
  if (!live || live.reused) return LIVE_ROSTER_CACHE_TTL_MS; // retry soon after an error
  const now = Date.now();
  const games = live.games || [];
  const startOf = (g) => (g.startTimeUTC ? Date.parse(g.startTimeUTC) : NaN);
  const underway = games.some((g) =>
    ACTIVE_GAME_STATES.has(g.state) || (g.state === "FUT" && startOf(g) <= now)
  );
  if (underway) return LIVE_ROSTER_CACHE_TTL_MS;

  const upcoming = games.filter((g) => g.state === "FUT");
  // An upcoming game with no start time (a Worker that predates
  // startTimeUTC) — can't tell when it starts, so keep polling normally.
  if (upcoming.some((g) => Number.isNaN(startOf(g)))) return LIVE_ROSTER_CACHE_TTL_MS;
  const nextStart = Math.min(...upcoming.map(startOf));
  const untilNext = Number.isFinite(nextStart) ? nextStart - LIVE_PREGAME_LEAD_MS - now : LIVE_IDLE_MAX_MS;
  return Math.max(LIVE_ROSTER_CACHE_TTL_MS, Math.min(LIVE_IDLE_MAX_MS, untilNext));
}

// True for a season that's already over (NHL seasons wrap up by June) —
// no live games to check for, and its totals never change. Same rule as
// worker.js's lastCompletedSeasonId.
function isCompletedSeason(season) {
  const now = new Date();
  const year = now.getUTCFullYear();
  const lastCompletedEnd = now.getUTCMonth() + 1 >= 7 ? year : year - 1;
  return parseInt(String(season).slice(4), 10) <= lastCompletedEnd;
}

// "William Nylander" -> "w. nylander" — how live box scores name players.
function abbreviatedNameKey(fullName) {
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return fullName.toLowerCase();
  return `${parts[0].charAt(0)}. ${parts.slice(1).join(" ")}`.toLowerCase();
}

// Adds live game points onto season-to-date totals (matched by NHL
// playerId). Anyone in the live data but not the totals — e.g. everyone,
// on opening night — gets a new record; their full name comes from
// `knownPlayers` (another season's roster) when possible, else the box
// score's abbreviated one ("W. Nylander"), which resolvePlayer can still
// match against a full name.
function mergeLivePlayers(basePlayers, livePlayers, knownPlayers) {
  const byId = new Map(basePlayers.map((p) => [p.playerId, { ...p }]));
  const knownById = new Map(knownPlayers.map((p) => [p.playerId, p]));
  livePlayers.forEach((lp) => {
    const existing = byId.get(lp.playerId);
    if (existing) {
      existing.goals += lp.goals;
      existing.assists += lp.assists;
      existing.points += lp.points;
      existing.gamesPlayed += lp.gamesPlayed;
      existing.byDate = lp.byDate; // per-night split, for the Standings "Tonight" column
      return;
    }
    const known = knownById.get(lp.playerId);
    const abbreviated = !known;
    byId.set(lp.playerId, {
      playerId: lp.playerId,
      skaterFullName: known ? known.skaterFullName : lp.name,
      lastName: known ? known.lastName : lp.name.replace(/^\S+\s+/, ""),
      positionCode: known ? known.positionCode : undefined,
      teamAbbrevs: lp.team,
      goals: lp.goals,
      assists: lp.assists,
      points: lp.points,
      gamesPlayed: lp.gamesPlayed,
      byDate: lp.byDate,
      liveOnly: true,
      nameIsAbbreviated: abbreviated,
    });
  });
  return [...byId.values()];
}

// Fetches the full-season roster (~900+ skaters). The NHL's stats API now
// answers at most 100 rows a request whatever `limit` says (limit=-1 used to
// return every row, and a roster that was silently cut to its first 100
// names made every score wrong), so it comes in pages — see
// fetchPlayersPaged. For the season being played, live game points
// (fetchLive) are merged in when the backend supports it.
//
// Concurrent calls for the same season (e.g. the standings table and the
// chart on page load) share one in-flight request instead of each
// fetching before the other's result is cached.
const rosterRequests = new Map(); // season -> in-flight Promise
function fetchAllPlayersForSeason(season) {
  const cached = getCachedRoster(season);
  if (cached) {
    markTiming("roster:cached");
    return Promise.resolve(cached);
  }
  const key = String(season);
  if (!rosterRequests.has(key)) {
    rosterRequests.set(key, loadRosterForSeason(season).finally(() => rosterRequests.delete(key)));
  }
  return rosterRequests.get(key);
}

// ---- Completed seasons ---------------------------------------------------
// A finished season's totals never change, so they're served as a static
// file (data/season-<id>.json, trimmed to the fields the site uses — see
// .github/scripts/snapshot-standings.mjs) instead of through the Worker,
// which was the slowest request on every page load. They're also kept in
// localStorage, so returning visitors skip even that download. Seasons
// without a file (older ones the Players page can browse) still come
// from the Worker.
const SEASON_FILE_FIELDS = ["playerId", "skaterFullName", "lastName", "teamAbbrevs", "positionCode", "gamesPlayed", "goals", "assists", "points"];
const SEASON_STORE_KEY_PREFIX = "nhl-points-season:v1:";

function loadStoredSeason(season) {
  try {
    const raw = localStorage.getItem(SEASON_STORE_KEY_PREFIX + season);
    const players = raw ? JSON.parse(raw) : null;
    return Array.isArray(players) && players.length ? players : null;
  } catch {
    return null;
  }
}

function storeSeason(season, players) {
  try {
    const trimmed = players.map((p) => Object.fromEntries(SEASON_FILE_FIELDS.map((k) => [k, p[k]])));
    localStorage.setItem(SEASON_STORE_KEY_PREFIX + season, JSON.stringify(trimmed));
  } catch {
    // ignore (storage full/disabled) — next visit just downloads it again
  }
}

async function fetchCompletedSeason(season) {
  const stored = loadStoredSeason(season);
  if (stored) return stored;

  let players = null;
  try {
    const res = await fetch(`data/season-${season}.json`);
    if (res.ok) players = (await res.json()).players;
  } catch {
    // no file for this season — fall through to the Worker
  }
  if (!Array.isArray(players) || !players.length) {
    players = await fetchSeasonTotals(season, null);
  }
  storeSeason(season, players);
  return players;
}

// Season totals from the Worker, optionally only from games before
// `before` (YYYY-MM-DD) — see fetchLive.
//
// The totals from before the live window (`before` = live.from) are made
// of finished games, so they don't move for the rest of the day — yet every
// roster refresh (every couple of minutes during games) used to download
// them again, a page request each. They're kept per (season, window start),
// in memory and in localStorage, for TOTALS_TTL_MS: a refresh is then just
// the live request, and so is a returning visitor's first load. A new day
// moves the window start, so yesterday's entry is simply never asked for
// again (and is cleared when today's is saved). Totals without a window
// (the offseason, or no live data) are fetched every time, as before.
const TOTALS_STORE_KEY_PREFIX = "nhl-points-totals:v1:";
const TOTALS_TTL_MS = 6 * 60 * 60 * 1000;
const totalsRequests = new Map(); // "season|before" -> { at, request }

function loadStoredTotals(season, before) {
  try {
    const { savedAt, players } = JSON.parse(localStorage.getItem(`${TOTALS_STORE_KEY_PREFIX}${season}:${before}`) || "null") || {};
    return Date.now() - savedAt < TOTALS_TTL_MS && Array.isArray(players) && players.length ? players : null;
  } catch {
    return null;
  }
}

function storeTotals(season, before, players) {
  try {
    Object.keys(localStorage)
      .filter((key) => key.startsWith(`${TOTALS_STORE_KEY_PREFIX}${season}:`))
      .forEach((key) => localStorage.removeItem(key));
    localStorage.setItem(`${TOTALS_STORE_KEY_PREFIX}${season}:${before}`, JSON.stringify({ savedAt: Date.now(), players }));
  } catch {
    // ignore (storage full/disabled) — it's just fetched again next time
  }
}

// Only the fields the site uses, so what's stored (and what comes back) is
// the same whether it was fetched or remembered.
const trimPlayers = (players) => players.map((p) => Object.fromEntries(SEASON_FILE_FIELDS.map((k) => [k, p[k]])));

async function fetchSeasonTotals(season, before) {
  if (!before) {
    const players = await fetchPlayersPaged({ season });
    markTiming("season:response");
    return players;
  }

  const key = `${season}|${before}`;
  const kept = totalsRequests.get(key);
  if (kept && Date.now() - kept.at < TOTALS_TTL_MS) return kept.request;

  const stored = loadStoredTotals(season, before);
  if (stored) markTiming("totals:cached");
  const request = stored
    ? Promise.resolve(stored)
    : fetchPlayersPaged({ season, before }).then((players) => {
      const trimmed = trimPlayers(players);
      storeTotals(season, before, trimmed);
      markTiming("totals:response");
      return trimmed;
    });
  totalsRequests.set(key, { at: Date.now(), request });
  request.catch(() => totalsRequests.delete(key)); // a failure isn't remembered
  return request;
}

// Every skater matching `filters` (season, and optionally before=YYYY-MM-DD),
// fetched a page at a time — the NHL's stats API caps a request at 100 rows.
// The first page says how many there are in all; the rest are fetched
// together. Ordered by points (then the Worker's own id tiebreak — the NHL
// no longer sorts by name) so the pages tile exactly, and a player who still
// came back twice or not at all is caught by the count check below: the
// whole fetch is tried once more, then fails loudly rather than score anyone
// from a partial roster.
const PLAYERS_PAGE_SIZE = 100;

async function fetchPlayersPaged(filters, attempt = 1) {
  const page = async (start) => {
    const params = new URLSearchParams({ ...filters, limit: PLAYERS_PAGE_SIZE, start, sort: "p", dir: "DESC" });
    const body = await fetch(`${API_BASE}/api/players?${params}`).then((r) => r.json());
    if (!Array.isArray(body.players)) throw new Error(body.error || "No players in the response");
    return body;
  };
  const first = await page(0);
  const total = first.total || first.players.length;
  const starts = [];
  for (let start = PLAYERS_PAGE_SIZE; start < total; start += PLAYERS_PAGE_SIZE) starts.push(start);
  const rest = await Promise.all(starts.map(page));

  const byId = new Map();
  [first, ...rest].forEach((body) => body.players.forEach((p) => byId.set(p.playerId, p)));
  if (byId.size < total) {
    if (attempt < 2) return fetchPlayersPaged(filters, attempt + 1);
    throw new Error(`Only ${byId.size} of ${total} players came back`);
  }
  return [...byId.values()];
}

// ---- Speculative season-totals fetch --------------------------------------
// Season totals for the season being played are fetched from before the
// live window's first date (live.from), which normally means waiting for
// /api/live first. To save that round trip, the last live window is
// remembered across visits: if it's from today (Eastern), the totals are
// requested in parallel with /api/live using its `from`, and only refetched
// if the live response turns out to have moved on.
const LIVE_WINDOW_KEY = "nhl-points-live-window";

// Also kept: the current date's games (state and start time), so a later
// visit can tell whether tonight's games should be under way by now — see
// expectingTonight in standings.js.
function rememberLiveWindow(live) {
  try {
    const dates = live.dates || [];
    const currentDate = dates[dates.length - 1] || null;
    const games = (live.games || [])
      .filter((g) => g.date === currentDate)
      .map((g) => ({ state: g.state, startTimeUTC: g.startTimeUTC }));
    localStorage.setItem(LIVE_WINDOW_KEY, JSON.stringify({ from: live.from, currentDate, games }));
  } catch {
    // ignore (storage disabled)
  }
}

function loadLiveWindow() {
  try {
    return JSON.parse(localStorage.getItem(LIVE_WINDOW_KEY) || "null");
  } catch {
    return null;
  }
}

function guessLiveFrom() {
  const saved = loadLiveWindow();
  return saved && saved.from && saved.currentDate === easternDate() ? saved.from : null;
}

async function loadRosterForSeason(season) {
  markTiming("roster:start");
  if (isCompletedSeason(season)) {
    const players = await fetchCompletedSeason(season);
    setCachedRoster(season, players, LIVE_IDLE_MAX_MS); // final — nothing to refresh
    return players;
  }

  // Everything this needs, requested at once: live points, the totals
  // they're added to (on a guessed window — see guessLiveFrom), and last
  // season's roster (full names for anyone only in the live data).
  // (Prior season computed here rather than via teams.js's
  // previousSeasonId — the Players page loads this file without teams.js.)
  const priorSeason = `${parseInt(String(season).slice(0, 4), 10) - 1}${parseInt(String(season).slice(4), 10) - 1}`;
  const guessedFrom = guessLiveFrom();
  const knownPromise = fetchAllPlayersForSeason(priorSeason).catch(() => []);
  const guessedTotals = guessedFrom ? fetchSeasonTotals(season, guessedFrom).catch(() => null) : null;
  const live = await fetchLive();
  const useLive = Boolean(live && live.season === String(season));

  let players;
  if (useLive) {
    const guessed = guessedFrom === live.from ? await guessedTotals : null;
    players = guessed || await fetchSeasonTotals(season, live.from);
  } else {
    players = await fetchSeasonTotals(season, null);
  }

  if (!useLive) {
    // No games in the live window at all (e.g. the offseason) — totals
    // can't move, so there's no need to keep asking every few minutes.
    const idle = live && !live.reused && live.season === null;
    setCachedRoster(season, players, idle ? LIVE_IDLE_MAX_MS : ROSTER_CACHE_TTL_MS);
    return players;
  }

  const knownPlayers = await knownPromise;
  const merged = mergeLivePlayers(players, live.players, knownPlayers);
  setCachedRoster(season, merged, liveRefreshMs(live));
  markTiming("roster:ready");
  return merged;
}

// Groups a roster fetch by lowercased full name, so a name shared by
// more than one player in the league (it happens — e.g. two different
// "Elias Pettersson"s) can be detected instead of one silently
// overwriting the other in a plain name->player map.
//
// The NHL sometimes lists a nickname in parentheses, e.g.
// "John (Jack) Roslovic" — those are also indexed as "Jack Roslovic" and
// "John Roslovic" so either spelling in teams.js still matches. Each
// player is also indexed by "#<playerId>" for teams.js entries that pin
// an `id` (see resolvePlayer).
function buildRosterIndex(roster) {
  const index = new Map();
  const add = (key, p) => {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(p);
  };
  roster.forEach((p) => {
    const fullName = p.skaterFullName.toLowerCase();
    const keys = new Set([fullName]);
    const nickname = fullName.match(/^(.*?)\s*\(([^)]+)\)\s*(.*)$/);
    if (nickname) {
      const [, given, nick, rest] = nickname;
      keys.add(`${nick} ${rest}`.trim());
      keys.add(`${given} ${rest}`.trim());
    }
    keys.forEach((key) => add(key, p));
    add(`#${p.playerId}`, p);
    // Live-only records named like "W. Nylander" (see mergeLivePlayers)
    // also go under a separate abbreviated key for resolvePlayer's
    // fallback — never mixed in with full-name matches.
    if (p.nameIsAbbreviated) add(`~${fullName}`, p);
  });
  return index;
}

// Resolves one player by name against a roster index built above.
// idHint (optional NHL playerId — see teams.js) wins outright when set,
// so a player still resolves if the NHL changes how it spells their
// name. teamHint/positionHint (both optional, e.g. "VAN"/"C") narrow
// the match when more than one player shares that name.
// Returns one of:
//   { player, ambiguous: false }              - resolved (0 or 1 match)
//   { player: null, ambiguous: true, candidates } - still >1 match
function resolvePlayer(rosterIndex, name, teamHint, positionHint, idHint) {
  if (idHint) {
    const [player] = rosterIndex.get(`#${idHint}`) || [];
    return { player: player || null, ambiguous: false };
  }
  let candidates = rosterIndex.get(name.toLowerCase()) || [];
  // No full-name match: try a live-only player known just by an
  // abbreviated name, e.g. "W. Nylander" for "William Nylander".
  if (!candidates.length) candidates = rosterIndex.get(`~${abbreviatedNameKey(name)}`) || [];
  if (candidates.length <= 1) {
    return { player: candidates[0] || null, ambiguous: false };
  }

  let filtered = candidates;
  if (teamHint) {
    filtered = filtered.filter((p) => p.teamAbbrevs.split(",").includes(teamHint));
  }
  if (positionHint) {
    filtered = filtered.filter((p) => p.positionCode === positionHint);
  }

  if (filtered.length === 1) {
    return { player: filtered[0], ambiguous: false };
  }
  return { player: null, ambiguous: true, candidates: filtered.length ? filtered : candidates };
}

// Live injury status. The NHL's own API has no injury/status field at
// all (checked the roster and player-landing endpoints), so this uses
// ESPN's unofficial site API instead — it's undocumented and could
// change or be blocked without notice, so failures here are handled by
// just showing no injury data rather than breaking the page.
const ESPN_INJURIES_URL = "https://site.api.espn.com/apis/site/v2/sports/hockey/nhl/injuries";
const INJURY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const INJURY_CACHE_KEY = "nhl-points-injury-cache";

// Names come from two different providers (NHL's API and ESPN's), so
// match loosely: lowercase and strip accents ("Tim Stützle" vs a possible
// ASCII "Tim Stutzle").
function normalizePlayerName(name) {
  return name
    .normalize("NFD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .trim();
}

async function fetchInjuries() {
  try {
    const raw = sessionStorage.getItem(INJURY_CACHE_KEY);
    if (raw) {
      const { timestamp, entries } = JSON.parse(raw);
      if (Date.now() - timestamp < INJURY_CACHE_TTL_MS) return new Map(entries);
    }
  } catch {
    // ignore (storage disabled/corrupt)
  }

  try {
    const data = await fetch(ESPN_INJURIES_URL).then((r) => r.json());
    const entries = [];
    (data.injuries || []).forEach((team) => {
      (team.injuries || []).forEach((injury) => {
        const name = injury.athlete && injury.athlete.displayName;
        if (!name) return;
        const details = injury.details || {};
        entries.push([normalizePlayerName(name), {
          status: injury.status || "Injured",
          comment: injury.shortComment || injury.longComment || "",
          type: details.type || "", // "Lower Body", "Concussion", ...
          // ESPN's estimate of when they're back ("YYYY-MM-DD") — a best
          // guess, and often just a default of about a week when nothing
          // more specific has been reported.
          returnDate: details.returnDate || null,
        }]);
      });
    });

    try {
      sessionStorage.setItem(INJURY_CACHE_KEY, JSON.stringify({ timestamp: Date.now(), entries }));
    } catch {
      // ignore (storage full/disabled)
    }

    return new Map(entries);
  } catch {
    return new Map();
  }
}

// The injury icon's tooltip: status and type, the expected return when it's
// still ahead of us (a passed date is stale, so it's left out), then the
// feed's comment — unless that's just a placeholder like "ir" or "out".
function injuryTooltip(injury) {
  const headline = [injury.status, injury.type].filter(Boolean).join(" · ");
  const back = injury.returnDate && injury.returnDate >= easternDate()
    ? `Expected back ${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${injury.returnDate}T12:00:00Z`))}`
    : "";
  const comment = injury.comment && injury.comment.length > 4 ? injury.comment : "";
  return [[headline, back].filter(Boolean).join(" — "), comment].filter(Boolean).join("\n");
}

// "YYYY-MM-DD" in US Eastern time for a moment (default: now) — the
// calendar the NHL files its games under (a 10pm ET puck drop is still
// that evening's game even once it's the next day in UTC), whatever
// timezone the viewer is in.
function easternDate(moment = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(moment)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// NHL team logo URL from the NHL's own asset CDN. It ships both "_dark"
// (drawn for dark backgrounds) and "_light" (for light backgrounds)
// variants of every team's mark — picking the one matching the current
// theme keeps thin/white-heavy logos from washing out. Callers bake this
// into the DOM at render time, so they re-render on the "themechange"
// event (see initTheme below) to pick up the other set.
function nhlLogoUrl(abbrev) {
  const variant = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  return `https://assets.nhle.com/logos/nhl/svg/${abbrev}_${variant}.svg`;
}

// A player's NHL.com headshot in a round frame (.player-photo in style.css):
// the NHL's own picture, as is, from its "latest" URL (the right team and
// season for whoever they are now). Their initials sit in the frame meanwhile
// — the photos are ~100 KB each, so they fill in after the page is up — and
// go once the picture has loaded (the pictures are transparent, so they'd
// show through). They stay if it doesn't load, or there's no id to look up.
// `ringColor` (a CSS color) tints the frame; it's muted otherwise.
const HEADSHOT_URL = "https://assets.nhle.com/mugs/nhl/latest/";

function playerPhoto(name, id, ringColor = null) {
  const initials = name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const photo = id
    ? `<img src="${HEADSHOT_URL}${id}.png" alt="" loading="lazy" decoding="async" onload="this.classList.add('is-loaded');this.parentElement.classList.add('has-photo')" onerror="this.remove()">`
    : "";
  const style = ringColor ? ` style="--team-color:${ringColor}"` : "";
  return `<span class="player-photo" aria-hidden="true"${style}><span class="player-initials">${initials}</span>${photo}</span>`;
}

// The day before a "YYYY-MM-DD" date. Done at noon UTC so the arithmetic
// can't be thrown off by a DST boundary.
function previousDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// A "night" is the NHL's US Eastern game date, rolling over at 6am Eastern
// rather than midnight: a late game running past midnight still belongs to
// that evening, and by morning it's already the next (not yet started)
// night. The NHL's own "current date" isn't used — it was still reporting
// the previous night at 10am. Shared by the Standings page's "Tonight"
// column and recap, and the team page's "Last Night" column.
const NIGHT_ROLLOVER_MS = 6 * 60 * 60 * 1000;

function currentNightDate() {
  return easternDate(new Date(Date.now() - NIGHT_ROLLOVER_MS));
}

// The night that just ended: the one before the current night.
function lastNightDate() {
  return previousDate(currentNightDate());
}

// The live roster as it stood at the end of `throughDate`: every night after
// it taken back out. (Live players carry their points split by game date —
// see /api/live in worker.js.)
function rosterThrough(roster, throughDate) {
  return roster.map((p) => {
    if (!p.byDate) return p;
    let goals = 0, assists = 0, points = 0;
    Object.entries(p.byDate).forEach(([date, day]) => {
      if (date > throughDate) {
        goals += day.goals;
        assists += day.assists;
        points += day.points;
      }
    });
    return { ...p, goals: p.goals - goals, assists: p.assists - assists, points: p.points - points };
  });
}

// Scores only go up, apart from the odd point the NHL takes back when it
// re-scores a play. A team falling by more than this between two readings is
// the data being wrong (the NHL changing its API, a partial response…), not
// hockey — so the page and the nightly snapshot hold the update back.
const SCORE_DROP_LIMIT = 10;

// { team|name, score } rows as a Map of team -> score.
function scoresByTeam(rows) {
  return new Map((rows || []).map((t) => [t.name ?? t.team, t.score]));
}

// The teams that fell by more than `limit` points from `before` to `after`
// (both Maps from scoresByTeam), biggest fall first.
function findScoreDrops(before, after, limit = SCORE_DROP_LIMIT) {
  const drops = [];
  if (!before) return drops;
  after.forEach((score, team) => {
    const was = before.get(team);
    if (was !== undefined && was - score > limit) drops.push({ team, before: was, after: score, drop: was - score });
  });
  return drops.sort((a, b) => b.drop - a.drop);
}

// Same idea for a logo the NHL supplies as a { light, dark } pair of URLs —
// e.g. a TV network's `logoUrls` on a game's tvBroadcasts entry.
function themedLogoUrl(logoUrls) {
  return logoUrls[document.documentElement.dataset.theme === "light" ? "light" : "dark"];
}

// Tap-to-show tooltips. Touch devices have no hover, so the native
// `title` tooltips on these icons/badges never appear on mobile. Tapping
// one shows its title text in a small popover instead; tapping anywhere
// else (or scrolling) closes it. Works on desktop clicks too. Uses event
// delegation since table rows are re-rendered on every refresh.
const TAP_TIP_SELECTOR = ".injury-icon, .warn, .traded-badge, .prev-team, #last-night-header, #tonight-header, .watch-label, .watch-logo, .watch-badge";
let tapTipEl = null;
let tapTipAnchor = null;

function hideTapTip() {
  if (tapTipEl) tapTipEl.hidden = true;
  tapTipAnchor = null;
}

function showTapTip(anchor) {
  if (!tapTipEl) {
    tapTipEl = document.createElement("div");
    tapTipEl.className = "tap-tip";
    tapTipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tapTipEl);
  }
  tapTipEl.textContent = anchor.getAttribute("title");
  tapTipEl.hidden = false;
  tapTipAnchor = anchor;

  // Center under the anchor, clamped to the viewport with an 8px margin;
  // flip above it if there's no room below.
  const a = anchor.getBoundingClientRect();
  const t = tapTipEl.getBoundingClientRect();
  const left = Math.min(Math.max(8, a.left + a.width / 2 - t.width / 2), document.documentElement.clientWidth - t.width - 8);
  const below = a.bottom + 6;
  const top = below + t.height > document.documentElement.clientHeight - 8 ? a.top - t.height - 6 : below;
  tapTipEl.style.left = `${left + window.scrollX}px`;
  tapTipEl.style.top = `${top + window.scrollY}px`;
}

document.addEventListener("click", (e) => {
  const anchor = e.target.closest(TAP_TIP_SELECTOR);
  if (anchor && anchor.getAttribute("title") && anchor !== tapTipAnchor) {
    showTapTip(anchor);
  } else {
    hideTapTip();
  }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTapTip(); });
// Capture phase so scrolling inside the (horizontally scrollable) table
// closes it too, not just page scrolls.
document.addEventListener("scroll", hideTapTip, { capture: true, passive: true });
window.addEventListener("resize", hideTapTip);

// Adds a right-edge fade to any `.table-scroll` container that's
// actually scrollable, as a hint there's more to see — recalculated on
// resize and whenever a table's content changes (season switches,
// filtering, live score updates, etc.), since that's all this app ever
// does to these tables rather than removing them from the page.
function updateScrollShadows() {
  document.querySelectorAll(".table-scroll").forEach((el) => {
    const overflowing = el.scrollWidth > el.clientWidth + 1;
    // Only shown at the untouched starting position — once the user has
    // scrolled at all, they already know it's scrollable, so drop the
    // fade rather than have it sit over the middle of the content.
    el.classList.toggle("is-scrollable", overflowing && el.scrollLeft <= 1);
  });
}
window.addEventListener("resize", updateScrollShadows);
// Capture phase so a scroll inside the table itself (not just the page)
// is caught too.
document.addEventListener("scroll", updateScrollShadows, { capture: true, passive: true });
new MutationObserver(updateScrollShadows).observe(document.body, { childList: true, subtree: true });
updateScrollShadows();

// Light/dark toggle. The saved preference is also applied synchronously by
// an inline <script> at the top of each page's <head> (before style.css
// takes effect), so there's no flash of the wrong theme on load — this
// just keeps that in sync and wires up the button.
const THEME_KEY = "nhl-points-theme";

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll(".theme-toggle").forEach((btn) => {
    // Icon shows the theme a click switches *to*, so dark shows a sun
    // and light shows a moon — both plain currentColor strokes, so they
    // pick up the same muted/text colors as the rest of the nav instead
    // of an emoji's own fixed colors.
    const showSun = theme !== "light";
    // Not `.hidden = ...` — SVGElement doesn't reflect that IDL property
    // to the actual attribute the way HTMLElement does, so it would
    // silently no-op and never actually change what's rendered.
    btn.querySelector(".icon-sun").toggleAttribute("hidden", !showSun);
    btn.querySelector(".icon-moon").toggleAttribute("hidden", showSun);
    btn.setAttribute("aria-label", theme === "light" ? "Switch to dark theme" : "Switch to light theme");
  });
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    // ignore (storage disabled)
  }
  applyTheme(saved === "light" ? "light" : "dark");

  document.querySelectorAll(".theme-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore (storage disabled)
      }
      applyTheme(next);
      // Lets the standings chart (Chart.js colors aren't CSS-driven) know
      // to re-render itself with the new theme's colors.
      window.dispatchEvent(new CustomEvent("themechange", { detail: { theme: next } }));
    });
  });
}
initTheme();
