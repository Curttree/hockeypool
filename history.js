// Renders the "Standings Over Time" line chart below the standings
// table, from the daily snapshots captured by
// .github/workflows/snapshot-standings.yml into data/standings-history.json.
// That file itself is fetched once (it only changes once a day) — but the
// chart still polls, to keep today's live placeholder point up to date
// (see fetchLiveEntry).
const HISTORY_URL = "data/standings-history.json";
const PROJECTION_NOTE = "Dashed lines project each team's full-season pace.";
const chartCanvas = document.getElementById("standings-chart");
const chartStatus = document.getElementById("chart-status");
const chartHint = document.getElementById("chart-hint");
const rangeSelect = document.getElementById("chart-range");
const projectionNote = document.getElementById("projection-note");
const chartControls = document.getElementById("chart-controls");
const chartZoom = document.getElementById("chart-zoom");
const zoomInBtn = document.getElementById("zoom-in");
const zoomOutBtn = document.getElementById("zoom-out");
const zoomResetBtn = document.getElementById("zoom-reset");

// Days to look back from the most recent snapshot for each range option
// (null = no limit, show the whole season — "projected" is the same
// full-season view as "season", just with the trend line added too).
// Anchored to the latest snapshot's own date rather than today's real
// date, so the window doesn't look short just because today's snapshot
// hasn't run yet.
const RANGE_DAYS = { week: 7, month: 30, season: null, projected: null };

let historyData = null;
let chart = null;
let renderToken = 0;

// ---- Zoom -----------------------------------------------------------------
// chartjs-plugin-zoom (with hammerjs for touch) does the work; this is the
// buttons around it. The zoom survives the chart's polling updates, but a
// different season or range has different axes, so it starts fresh then.
const ZOOM_STEP = 1.25;
let chartViewKey = null;

function zoomPluginLoaded() {
  try {
    return Boolean(Chart.registry.plugins.get("zoom"));
  } catch {
    return false;
  }
}

function syncZoomButtons() {
  zoomResetBtn.disabled = !(chart && chart.isZoomedOrPanned && chart.isZoomedOrPanned());
}

function zoomChart(factor) {
  if (!chart || !chart.zoom) return;
  chart.zoom(factor);
  syncZoomButtons();
}

function resetChartZoom() {
  if (!chart || !chart.resetZoom) return;
  chart.resetZoom();
  syncZoomButtons();
}

zoomInBtn.addEventListener("click", () => zoomChart(ZOOM_STEP));
zoomOutBtn.addEventListener("click", () => zoomChart(1 / ZOOM_STEP));
zoomResetBtn.addEventListener("click", resetChartZoom);
chartCanvas.addEventListener("dblclick", resetChartZoom);

// ---- Table <-> chart hover linking --------------------------------------
// Hovering a standings row (standings.js) or a line here highlights that
// team in both places: its line thickens and comes to the front while the
// others fade, and its table row gets a bar in the line's color.
let highlightedTeam = null;

// Appends an alpha channel to a "#rrggbb" color.
function withAlpha(hex, alpha) {
  return hex + Math.round(alpha * 255).toString(16).padStart(2, "0");
}

// Re-styles the chart's datasets for the current highlightedTeam. Also
// called after every chart render, since those reset each dataset's
// colors back to its base values.
function applyLineHighlight() {
  if (!chart) return;
  chart.data.datasets.forEach((ds) => {
    const base = ds.baseColor;
    if (!base) return;
    const isTarget = ds.teamName === highlightedTeam;
    const faded = highlightedTeam && !isTarget;
    ds.borderColor = faded ? withAlpha(base, 0.18) : base;
    ds.backgroundColor = faded ? withAlpha(base, 0.18) : base;
    ds.borderWidth = isTarget ? 4 : faded ? 1.5 : 3;
    // Lower order draws on top in Chart.js.
    ds.order = isTarget ? -1 : 0;
  });
  chart.update("none");
}

function linkTeamHighlight(team) {
  if (team === highlightedTeam) return;
  highlightedTeam = team;
  applyLineHighlight();
  const ds = chart && chart.data.datasets.find((d) => d.teamName === team && !d.isProjection);
  if (typeof setLinkedRow === "function") setLinkedRow(team, ds ? ds.baseColor : null);
}

// Chart side of the link: the line nearest the pointer (within a small
// radius, so empty space clears it) is the one highlighted.
function onChartHover(evt, _elements, target) {
  const nearest = target.getElementsAtEventForMode(evt, "nearest", { intersect: false }, false)[0];
  let team = null;
  if (nearest && Math.hypot(nearest.element.x - evt.x, nearest.element.y - evt.y) < 24) {
    team = target.data.datasets[nearest.datasetIndex].teamName;
  }
  linkTeamHighlight(team);
}
chartCanvas.addEventListener("mouseleave", () => linkTeamHighlight(null));

const LAST_POINT_RADIUS = 14;
// Chart.js draws Image pointStyles at the image's own width/height and
// ignores pointRadius entirely, so an SVG with no intrinsic size (ours
// default to the browser's 300x150 fallback) renders huge. Forcing the
// Image element's width/height right after load fixes the drawn size.
const LOGO_SIZE = LAST_POINT_RADIUS * 2;

// Loaded once per image path and reused — Chart.js's pointStyle needs an
// already-loaded HTMLImageElement, not just a URL.
const logoCache = new Map();
function loadLogo(src) {
  if (!logoCache.has(src)) {
    logoCache.set(src, new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        img.width = LOGO_SIZE;
        img.height = LOGO_SIZE;
        resolve(img);
      };
      img.onerror = () => resolve(null); // missing/broken file -> fall back to a plain dot
      img.src = src;
    }));
  }
  return logoCache.get(src);
}

const DAY_MS = 24 * 60 * 60 * 1000;

// The x-axis is a plain linear scale of "days since the first point"
// (not Chart.js's category scale, which would space every point evenly
// regardless of the actual gap between dates) — this turns a numeric
// offset back into the calendar date it represents, for ticks/tooltips.
function formatDayOffset(baseTime, offset) {
  return new Date(baseTime + offset * DAY_MS).toISOString().slice(0, 10);
}

// ---- Projection ------------------------------------------------------------
// The NHL schedule (data/schedule.json, refreshed daily by
// .github/scripts/fetch-schedule.mjs): season -> NHL team -> its regular-season
// game dates. Stays null if the file can't be loaded, in which case there's
// nothing to project from and the Projected range shows just the real lines.
const SCHEDULE_URL = "data/schedule.json";
let scheduleData = null;

// date -> the NHL teams with a game that day, plus the season's first and
// last game dates, for the given season; null if there's no schedule for it.
function buildScheduleIndex(season) {
  const schedule = scheduleData && scheduleData[season];
  if (!schedule) return null;
  const playing = new Map();
  Object.entries(schedule).forEach(([abbrev, dates]) => {
    dates.forEach((date) => {
      if (!playing.has(date)) playing.set(date, new Set());
      playing.get(date).add(abbrev);
    });
  });
  if (!playing.size) return null;
  const dates = [...playing.keys()].sort();
  return { playing, firstDate: dates[0], lastDate: dates[dates.length - 1] };
}

// A player's pace weighs recent games more than old ones: games are bucketed
// into weeks — the one since the most recent Monday, then each full Monday-
// to-Sunday week before it — and each week counts half as much as the one
// after it (a game's weight halves every week), with everything older than
// the last week lumped in at that weight. The cut-offs are fixed Mondays
// rather than "7, 14, 21… days ago" so the same totals stay valid all week.
//
// Totals "as of" each cut-off come from data/pace-totals.json, written by
// the daily Action (.github/scripts/fetch-pace-totals.mjs — keep
// PACE_WINDOWS and the Monday rule in sync with it). Only a cut-off missing
// from that file (e.g. a Monday before the Action has run) is fetched from
// the stats API via the Worker, once per date, since a past date's totals
// never change.
const PACE_WINDOW_DAYS = 7;
const PACE_WINDOWS = 5;
const PACE_FILE_URL = "data/pace-totals.json";
let paceFileRequest = null;

// { season, boundaries: { "YYYY-MM-DD": { playerId: [points, gamesPlayed] } } }
// or null; fetched once per page.
function loadPaceFile() {
  if (!paceFileRequest) {
    paceFileRequest = fetch(PACE_FILE_URL)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return paceFileRequest;
}

// The last PACE_WINDOWS Mondays on or before `today`, newest first.
function paceBoundaries(today) {
  const t = Date.parse(`${today}T00:00:00Z`);
  const daysSinceMonday = (new Date(t).getUTCDay() + 6) % 7;
  const monday = t - daysSinceMonday * DAY_MS;
  return Array.from({ length: PACE_WINDOWS }, (_, i) => new Date(monday - i * PACE_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10));
}
const totalsBeforeCache = new Map(); // "season|date" -> Promise<Map<playerId, { points, gamesPlayed }>>

function fetchTotalsBefore(season, date) {
  const key = `${season}|${date}`;
  if (!totalsBeforeCache.has(key)) {
    const request = fetchPlayersPaged({ season, before: date })
      .then((players) => new Map(players.map((p) => [p.playerId, { points: p.points, gamesPlayed: p.gamesPlayed }])));
    totalsBeforeCache.set(key, request);
    request.catch(() => totalsBeforeCache.delete(key)); // a failure isn't remembered
  }
  return totalsBeforeCache.get(key);
}

// Season totals as of each weekly cut-off (index 0 = the most recent
// Monday). A cut-off before the season's first game has nothing yet, so it
// needs no data (null). Resolves to null if any request fails — the pace
// then falls back to the plain season average.
async function fetchWeeklyBoundaryTotals(season, firstGameDate) {
  const file = await loadPaceFile();
  const saved = (file && file.season === String(season) && file.boundaries) || {};
  return Promise.all(paceBoundaries(easternDate()).map((date) => {
    if (!(date > firstGameDate)) return null;
    if (saved[date]) {
      return new Map(Object.entries(saved[date]).map(([id, [points, gamesPlayed]]) => [Number(id), { points, gamesPlayed }]));
    }
    return fetchTotalsBefore(season, date);
  })).catch(() => null);
}

// Points per game played, recency-weighted (see PACE_WINDOW_DAYS), from
// the player's totals now and at each week boundary.
function recentPace(player, boundaryTotals) {
  let numerator = 0;
  let denominator = 0;
  let laterPoints = player.points;
  let laterGames = player.gamesPlayed;
  (boundaryTotals || []).forEach((totals, week) => {
    const earlier = (totals && totals.get(player.playerId)) || { points: 0, gamesPlayed: 0 };
    const weight = Math.pow(0.5, week);
    numerator += weight * (laterPoints - earlier.points);
    denominator += weight * (laterGames - earlier.gamesPlayed);
    laterPoints = earlier.points;
    laterGames = earlier.gamesPlayed;
  });
  const weight = Math.pow(0.5, (boundaryTotals || []).length);
  numerator += weight * laterPoints;
  denominator += weight * laterGames;
  return denominator > 0 ? numerator / denominator : 0;
}

// How much a player's missed games so far count against them: their share
// of their team's games played, with this many extra games "played" thrown
// in as a prior. So a few missed games early in the season barely register,
// while a player who keeps missing time is discounted more and more as the
// season goes on (6 of 12 games gives 81%; 30 of 60 gives 63%).
const AVAILABILITY_PRIOR_GAMES = 20;

// Each pool team's *current* roster for the projection: every active player
// (anyone traded away is gone from it, and anyone acquired is on it) with the
// NHL team whose schedule they follow, and `rate` — the points they're
// expected to add per game their team plays:
//   - their recent points per game played this season (see recentPace),
//     whatever they did before joining the team, so a player acquired in a
//     trade projects on their own record;
//   - times their availability (see AVAILABILITY_PRIOR_GAMES), unless
//     they're injured right now, since that absence is covered by:
//   - `returnDate`: someone on the injury report adds nothing until their
//     listed return date (ESPN's estimate, via fetchInjuries), and is
//     assumed healthy after it. A date that's already passed is stale and
//     ignored.
// Someone who hasn't played a game this season isn't counted until they do.
// Players who moved mid-season list their NHL teams in order, so the last one
// is the current team.
async function fetchPoolProjectionPlayers(season, schedule) {
  const [roster, boundaryTotals, injuries] = await Promise.all([
    fetchAllPlayersForSeason(season),
    fetchWeeklyBoundaryTotals(season, schedule.firstDate),
    fetchInjuries(),
  ]);
  const rosterIndex = buildRosterIndex(roster);
  const today = easternDate();

  // Games each NHL team has played before today.
  const gamesPlayedBy = new Map();
  schedule.playing.forEach((teams, date) => {
    if (date < today) teams.forEach((abbrev) => gamesPlayedBy.set(abbrev, (gamesPlayedBy.get(abbrev) || 0) + 1));
  });

  const result = new Map();
  getTeamsForSeason(season).forEach((team) => {
    const players = [];
    team.players.forEach((entry) => {
      const name = playerName(entry);
      if (getTradeInfo(season, team.name, name).tradedOut) return;
      const { player } = resolvePlayer(rosterIndex, name, playerTeamHint(entry), playerPositionHint(entry), playerIdHint(entry));
      if (!player || !(player.gamesPlayed > 0)) return;
      const nhlTeams = (player.teamAbbrevs || "").split(",");
      const abbrev = nhlTeams[nhlTeams.length - 1] || playerTeamHint(entry);
      if (!abbrev) return;

      const injury = injuries.get(normalizePlayerName(name));
      const returnDate = injury && injury.returnDate && injury.returnDate > today ? injury.returnDate : null;
      const availability = injury
        ? 1
        : Math.min(1, (player.gamesPlayed + AVAILABILITY_PRIOR_GAMES) / ((gamesPlayedBy.get(abbrev) || 0) + AVAILABILITY_PRIOR_GAMES));
      players.push({ abbrev, rate: recentPace(player, boundaryTotals) * availability, returnDate });
    });
    result.set(team.name, players);
  });
  return result;
}

// Every date from `start` through `end` ("YYYY-MM-DD", inclusive).
function datesBetween(start, end) {
  const dates = [];
  for (let t = Date.parse(start); t <= Date.parse(end); t += DAY_MS) dates.push(new Date(t).toISOString().slice(0, 10));
  return dates;
}

// Builds one dashed "projection" dataset per team: from the team's latest
// point, each day adds the rate of every player on its current roster whose
// NHL team has a game that day (and who isn't out injured), out to the last game of the regular season —
// so it stays flat on a day nobody plays. Returns [] if the season's already
// effectively over.
function buildProjectionDatasets(entries, teamNames, realDatasets, schedule, poolPlayers) {
  const baseTime = Date.parse(entries[0].date);
  const lastDate = entries[entries.length - 1].date;
  if (!(schedule.lastDate > lastDate)) return [];
  const future = datesBetween(lastDate, schedule.lastDate).slice(1);

  return teamNames
    .map((team, i) => {
      const lastPoint = realDatasets[i].data[realDatasets[i].data.length - 1];
      const players = poolPlayers.get(team);
      if (lastPoint.y == null || !players) return null; // no value at the last displayed point, or not a current team

      let gained = 0;
      const data = [{ x: lastPoint.x, y: lastPoint.y }].concat(
        future.map((date) => {
          const teamsPlaying = schedule.playing.get(date);
          if (teamsPlaying) {
            players.forEach((p) => {
              if (teamsPlaying.has(p.abbrev) && !(p.returnDate && date < p.returnDate)) gained += p.rate;
            });
          }
          return { x: (Date.parse(date) - baseTime) / DAY_MS, y: Math.round(lastPoint.y + gained) };
        })
      );

      return {
        label: `${team} (Projected)`,
        data,
        borderColor: realDatasets[i].baseColor,
        backgroundColor: realDatasets[i].baseColor,
        borderDash: [6, 4],
        // Only the end is marked, as on the real lines; hovering anywhere
        // along it still picks out a day.
        pointRadius: data.map((_, idx) => (idx === data.length - 1 ? 5 : 0)),
        pointHitRadius: 8,
        tension: 0,
        isProjection: true,
        projectionFor: i,
        teamName: team,
        baseColor: realDatasets[i].baseColor,
      };
    })
    .filter(Boolean);
}

// Chart.js colors are set via JS options, not CSS, so they don't follow
// the light/dark toggle on their own — reading the current theme's CSS
// variables here (rather than duplicating hex values) keeps this in sync
// with style.css automatically, whichever theme is active.
function chartChromeColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    text: styles.getPropertyValue("--text").trim(),
    muted: styles.getPropertyValue("--muted").trim(),
    border: styles.getPropertyValue("--border").trim(),
  };
}

function todayDateString() {
  return new Date().toISOString().slice(0, 10);
}

// The nightly Action always tags a snapshot with the *previous* day (it
// runs early morning, reporting on last night's games — see
// snapshot-standings.mjs), so there's never a persisted entry for today
// until tomorrow. This fills that gap with a live-computed one — reusing
// the exact same scoring logic the Standings table itself uses — so
// today's in-progress totals show up right away instead of only once the
// nightly Action gets around to them. It's provisional: recomputed on
// every render (poll or otherwise) and simply never written to disk, so
// once a real persisted entry for today exists (the Action having since
// run), that one wins and this stops getting called for that date.
async function fetchLiveEntry(season) {
  // ?preview-fx (standings.js): show the preview's made-up totals instead.
  if (typeof previewStandingsOverride !== "undefined" && previewStandingsOverride) {
    return { date: todayDateString(), standings: previewStandingsOverride };
  }
  const [roster, previousRoster] = await Promise.all([
    fetchAllPlayersForSeason(season),
    fetchAllPlayersForSeason(previousSeasonId(season)).catch(() => []),
  ]);
  const standings = computeStandings(season, getTeamsForSeason(season), roster, previousRoster);
  return {
    date: todayDateString(),
    standings: standings.map((t) => ({ team: t.name, score: t.score })),
  };
}

function filterByRange(entries, range) {
  const days = RANGE_DAYS[range];
  if (!days || entries.length === 0) return entries;

  const cutoff = new Date(entries[entries.length - 1].date);
  cutoff.setDate(cutoff.getDate() - (days - 1));
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  return entries.filter((e) => e.date >= cutoffStr);
}

// ---- Page-load intro -------------------------------------------------------
// When the page opens, the lines draw in from left to right with each
// team's logo riding the head of its line. Whenever a team's standings
// position moved on a day the logo is passing — up or down — it reacts the
// way the table's logos do (see playMoods in standings.js): a hop and a
// sparkle for moving up, a droop and a tear for moving down. When the
// lines have all arrived, each logo gets a moment of its own: the same
// mood, but for how its position changed over the *whole* range (with a
// "▲2"/"▼1" tag), or just a pop if it ended where it started. They
// arrive last place first, so the leader gets the finish.
//
// Only the first render of a page load plays it, and only when the site
// is being opened from somewhere else (see shouldPlayIntro): moving
// between the site's own pages, changing the range or season, the poll
// and the theme flip all show the chart silently, as before.
const INTRO_MS = 2800;
const INTRO_MOOD_MS = 900;
const OUTRO_MOOD_MS = 1400;
const OUTRO_STAGGER_MS = 110;
let introConsumed = false;
// While playing: { start, span (x-axis days covered), events (per dataset
// index: [{ x, mood }] — the day offsets where that team's rank changed),
// outro (per dataset index: { mood, spots, delay } — the arrival), outroMs }.
let intro = null;

function introElapsed() {
  return performance.now() - intro.start;
}

function introProgress() {
  return Math.min(1, introElapsed() / INTRO_MS);
}

function introDone() {
  return introElapsed() >= INTRO_MS + intro.outroMs;
}

// Whether this page load should play the intro. Skipped when the visitor
// got here from another page of this site (a nav link, the back link on a
// team page...) or by back/forward — they've seen it, and it would replay
// on every click. A fresh visit (typed URL, bookmark, a link from
// elsewhere) has no referrer or a foreign one, and plays it.
function shouldPlayIntro(referrer, navigationType, pageUrl) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  if (navigationType === "back_forward") return false;
  if (!referrer) return true;
  try {
    const from = new URL(referrer);
    const here = new URL(pageUrl);
    // Same origin isn't enough on GitHub Pages — other project sites share
    // it — so also require the referrer to be under this site's folder.
    const base = here.pathname.slice(0, here.pathname.lastIndexOf("/") + 1);
    return !(from.origin === here.origin && from.pathname.startsWith(base));
  } catch {
    return true;
  }
}

function currentNavigationType() {
  try {
    return performance.getEntriesByType("navigation")[0]?.type || "navigate";
  } catch {
    return "navigate";
  }
}

// Competition ranking (ties share a rank), same as the Standings table.
function ranksForEntry(entry) {
  const scored = entry.standings.filter((s) => typeof s.score === "number");
  return new Map(scored.map((s) => [s.team, 1 + scored.filter((o) => o.score > s.score).length]));
}

function buildIntroEvents(entries, teamNames, dayOffset) {
  const events = teamNames.map(() => []);
  let previous = ranksForEntry(entries[0]);
  for (let k = 1; k < entries.length; k++) {
    const current = ranksForEntry(entries[k]);
    teamNames.forEach((team, i) => {
      const from = previous.get(team);
      const to = current.get(team);
      if (from === undefined || to === undefined || from === to) return;
      events[i].push({ x: dayOffset(entries[k].date), mood: to < from ? "happy" : "sad" });
    });
    previous = current;
  }
  return events;
}

// Each team's arrival moment: how its rank at the end of the range
// compares with its rank at the start. Teams arrive last place first.
function buildIntroOutro(entries, teamNames) {
  const first = ranksForEntry(entries[0]);
  const last = ranksForEntry(entries[entries.length - 1]);
  const worst = Math.max(1, ...last.values());
  return teamNames.map((team) => {
    const from = first.get(team);
    const to = last.get(team);
    const spots = from !== undefined && to !== undefined ? from - to : 0; // + = moved up
    return {
      mood: spots > 0 ? "happy" : spots < 0 ? "sad" : "pop",
      spots,
      delay: (worst - (to === undefined ? worst : to)) * OUTRO_STAGGER_MS,
    };
  });
}

// The arrival effect a team's logo is showing `sinceOutro` ms into the
// outro, or null (not its turn yet, or it's finished).
function introOutroAt(datasetIndex, sinceOutro) {
  const o = intro.outro[datasetIndex];
  if (!o) return null;
  const age = sinceOutro - o.delay;
  if (age < 0 || age >= OUTRO_MOOD_MS) return null;
  return { mood: o.mood, p: age / OUTRO_MOOD_MS, spots: o.spots, arrival: true };
}

// The mood a team's logo is showing when the intro has drawn up to
// `valueX` (in x-axis days), or null. It starts when the head reaches the
// day the rank changed and lasts INTRO_MOOD_MS (the intro runs at a
// constant speed, so distance along the axis is time).
function introMoodAt(datasetIndex, valueX) {
  const events = intro.events[datasetIndex];
  if (!events) return null;
  let latest = null;
  for (const ev of events) if (ev.x <= valueX) latest = ev;
  if (!latest) return null;
  const age = ((valueX - latest.x) / intro.span) * INTRO_MS;
  return age < INTRO_MOOD_MS ? { mood: latest.mood, p: age / INTRO_MOOD_MS } : null;
}

// One team's logo (or a plain dot, for a team without one) at the head of
// its line, with its mood applied. Same sizes as the end-of-line logos it
// hands over to when the intro finishes.
function drawIntroHead(ctx, ds, x, y, fx) {
  const logo = Array.isArray(ds.pointStyle) ? ds.pointStyle[ds.pointStyle.length - 1] : null;
  ctx.save();
  ctx.translate(x, y);
  if (fx && fx.mood === "happy") {
    const hop = Math.abs(Math.sin(fx.p * Math.PI * 2));
    ctx.translate(0, -7 * hop);
    ctx.rotate(Math.sin(fx.p * Math.PI * 4) * 0.17);
    ctx.scale(1 + 0.12 * hop, 1 + 0.12 * hop);
  } else if (fx && fx.mood === "pop") {
    // Ended where it started: a quick swell and settle.
    const s = 1 + 0.25 * Math.sin(Math.PI * Math.min(1, fx.p * 2));
    ctx.scale(s, s);
  } else if (fx) {
    const env = Math.min(1, fx.p / 0.2, (1 - fx.p) / 0.2);
    ctx.translate(0, 3 * env);
    ctx.rotate(-0.24 * env);
    ctx.scale(1 - 0.12 * env, 1 - 0.12 * env);
    ctx.filter = `grayscale(${0.8 * env}) brightness(${1 - 0.2 * env})`;
  }
  if (logo && typeof logo === "object") {
    ctx.drawImage(logo, -LOGO_SIZE / 2, -LOGO_SIZE / 2, LOGO_SIZE, LOGO_SIZE);
  } else {
    ctx.fillStyle = ds.baseColor;
    ctx.beginPath();
    ctx.arc(0, 0, 5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  if (!fx) return;
  ctx.save();
  ctx.font = "13px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (fx.mood === "happy") {
    ctx.globalAlpha = Math.sin(Math.PI * fx.p);
    ctx.fillText("✨", x + 11, y - 15 - 6 * fx.p);
    if (fx.arrival) {
      // The arrival gets a second sparkle, a beat behind the first.
      const q = Math.min(1, Math.max(0, (fx.p - 0.2) / 0.8));
      ctx.globalAlpha = Math.sin(Math.PI * q);
      ctx.fillText("✨", x - 10, y - 12 - 8 * q);
    }
  } else if (fx.mood === "sad") {
    ctx.globalAlpha = Math.sin(Math.PI * Math.min(1, Math.max(0, (fx.p - 0.15) / 0.85)));
    ctx.fillText("💧", x - 9, y + 4 + 14 * fx.p);
  }

  // How far it moved over the whole range, to the left of the logo (the
  // right edge of the chart has no room), fading in and out with the effect.
  if (fx.arrival && fx.spots) {
    const up = fx.spots > 0;
    ctx.globalAlpha = Math.min(1, fx.p / 0.15, (1 - fx.p) / 0.25);
    ctx.font = "700 12px sans-serif";
    ctx.textAlign = "right";
    const text = `${up ? "▲" : "▼"}${Math.abs(fx.spots)}`;
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
    ctx.strokeText(text, x - 19, y);
    ctx.fillStyle = up ? "#2fb56a" : "#e5534b";
    ctx.fillText(text, x - 19, y);
  }
  ctx.restore();
}

// Reveals the datasets left to right behind a moving clip edge, then draws
// the heads on top. The clip stops just short of the right edge until the
// very end, so the final point's own logo doesn't peek out under its head.
const introPlugin = {
  id: "intro",
  beforeDatasetsDraw(c) {
    if (!intro) return;
    const t = introProgress();
    const edge = c.scales.x.getPixelForValue(t * intro.span);
    const clipRight = introDone() ? c.width : Math.min(edge, c.chartArea.right - LOGO_SIZE / 2 - 1);
    c.ctx.save();
    c.ctx.beginPath();
    c.ctx.rect(0, 0, Math.max(0, clipRight), c.height);
    c.ctx.clip();
    intro.clipped = true;
  },
  afterDatasetsDraw(c) {
    if (!intro || !intro.clipped) return;
    intro.clipped = false;
    c.ctx.restore();
    if (introDone()) return; // the real end-of-line logos take over
    const t = introProgress();
    const valueX = t * intro.span;
    const edge = c.scales.x.getPixelForValue(valueX);
    const sinceOutro = introElapsed() - INTRO_MS;
    c.data.datasets.forEach((ds, i) => {
      if (ds.isProjection || !c.isDatasetVisible(i)) return;
      if (t >= 1) {
        // Arrived: the head sits on the line's last point.
        const last = c.getDatasetMeta(i).data[ds.data.length - 1];
        if (!last || !Number.isFinite(last.y)) return;
        drawIntroHead(c.ctx, ds, last.x, last.y, introOutroAt(i, sinceOutro));
        return;
      }
      const found = c.getDatasetMeta(i).dataset.interpolate({ x: edge }, "x");
      const p = Array.isArray(found) ? found[0] : found;
      if (!p || !Number.isFinite(p.y)) return;
      drawIntroHead(c.ctx, ds, p.x, p.y, introMoodAt(i, valueX));
    });
  },
};

// Chart.js clips each dataset (points included) to the plot area, so a head
// logo sitting at or past an edge of a zoomed or panned chart is drawn cut
// off. This paints the whole logo over it again, from the same spot, for any
// head whose logo crosses an edge. A head farther out than that is simply
// off the chart, so nothing is drawn for it.
const headEdgePlugin = {
  id: "headEdge",
  afterDatasetsDraw(c) {
    if (intro) return; // the intro draws its own heads
    const { left, right, top, bottom } = c.chartArea;
    const half = LOGO_SIZE / 2;
    c.data.datasets.forEach((ds, i) => {
      if (ds.isProjection || !c.isDatasetVisible(i) || !ds.pointStyle) return;
      const lastIndex = ds.data.length - 1;
      const logo = ds.pointStyle[lastIndex];
      const head = c.getDatasetMeta(i).data[lastIndex];
      if (!(logo instanceof Image) || !head || !Number.isFinite(head.x) || !Number.isFinite(head.y)) return;
      const inside = head.x - half >= left && head.x + half <= right && head.y - half >= top && head.y + half <= bottom;
      const offChart = head.x + half < left || head.x - half > right || head.y + half < top || head.y - half > bottom;
      if (inside || offChart) return;
      c.ctx.drawImage(logo, head.x - half, head.y - half, LOGO_SIZE, LOGO_SIZE);
    });
  },
};

// Chart.js has nothing to animate here (its own creation animation is
// switched off), so the intro just asks it to repaint every frame.
function runIntro(c) {
  const mine = intro;
  const tick = () => {
    if (intro !== mine || chart !== c) return; // superseded by a newer render
    const done = introDone();
    if (done) intro = null;
    c.draw();
    if (!done) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// The trade deadline, marked as a dashed amber line with a small label at
// the top, in whichever range being shown it falls inside — the Projected
// range always reaches it, the Season range once it has passed, and a
// shorter range if it happens to be in that window. Out of range, nothing. Its position and text come from the
// chart's `options.plugins.tradeDeadline` ({ x, label }, x null = none),
// set on every render in renderChart.
const DEADLINE_COLOR = "#ffb020";
const tradeDeadlinePlugin = {
  id: "tradeDeadline",
  afterDatasetsDraw(c, _args, opts) {
    if (!opts || opts.x == null) return;
    const { left, right, top, bottom } = c.chartArea;
    const x = Math.round(c.scales.x.getPixelForValue(opts.x)) + 0.5;
    if (x < left || x > right) return; // outside the range being shown
    const ctx = c.ctx;
    ctx.save();
    ctx.strokeStyle = DEADLINE_COLOR;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    // The label sits on whichever side of the line has room (with some to
    // spare: projected lines end near the right edge, often up at the top).
    ctx.font = "600 11px sans-serif";
    ctx.fillStyle = DEADLINE_COLOR;
    ctx.textBaseline = "top";
    const flip = x + 40 + ctx.measureText(opts.label).width > right;
    ctx.textAlign = flip ? "right" : "left";
    ctx.fillText(opts.label, flip ? x - 6 : x + 6, top + 4);
    ctx.restore();
  },
};

// Each team's projected final total, listed down the right of the chart in
// the Projected range. Teams often finish within a few points of each other
// (a few pixels, on this axis), so the labels don't sit right on the line
// ends: they get a gutter of their own, are pushed apart just enough to stay
// readable, and a thin line in the team's color ties each to its line's end.
const PROJECTED_LABEL_HEIGHT = 16;
const PROJECTED_LABEL_LEADER = 22; // from the plot's right edge to the text
const PROJECTED_LABEL_FONT = "600 12px sans-serif";
// Narrower charts than this (phones) show only the number, not the name.
const PROJECTED_LABEL_NAME_MIN_WIDTH = 560;

// Moves label centers (sorted top to bottom) apart until they're at least
// `gap` from each other, keeping each crowded group centered on where its
// labels want to be, and all of them between `min` and `max`.
function spreadLabels(wanted, gap, min, max) {
  const groups = [];
  const place = (g) => {
    const height = (g.count - 1) * gap;
    g.top = Math.max(min, Math.min(max - height, g.sum / g.count - height / 2));
  };
  wanted.forEach((y) => {
    let group = { sum: y, count: 1 };
    place(group);
    while (groups.length) {
      const above = groups[groups.length - 1];
      if (above.top + above.count * gap <= group.top) break;
      groups.pop();
      group = { sum: above.sum + group.sum, count: above.count + group.count };
      place(group);
    }
    groups.push(group);
  });
  return groups.flatMap((g) => Array.from({ length: g.count }, (_, i) => g.top + i * gap));
}

function projectedLabelText(c, ds) {
  const total = String(ds.data[ds.data.length - 1].y);
  return c.width < PROJECTED_LABEL_NAME_MIN_WIDTH ? total : `${total} ${ds.teamName}`;
}

const projectedTotalsPlugin = {
  id: "projectedTotals",
  // Makes room for the labels, and gives it back in the other ranges.
  beforeLayout(c) {
    const { ctx } = c;
    ctx.save();
    ctx.font = PROJECTED_LABEL_FONT;
    // Every team's, shown or not, so the plot keeps its width as teams are
    // compared.
    const widths = c.data.datasets.filter((ds) => ds.isProjection).map((ds) => ctx.measureText(projectedLabelText(c, ds)).width);
    ctx.restore();
    c.options.layout.padding = { right: widths.length ? Math.ceil(Math.max(...widths)) + PROJECTED_LABEL_LEADER : 0 };
  },
  afterDatasetsDraw(c) {
    const { left, right, top, bottom } = c.chartArea;
    const labels = [];
    c.data.datasets.forEach((ds, i) => {
      if (!ds.isProjection || !c.isDatasetVisible(i)) return;
      const end = c.getDatasetMeta(i).data[ds.data.length - 1];
      if (!end || !Number.isFinite(end.x) || !Number.isFinite(end.y)) return;
      // Zoomed or panned away from this line's end: nothing to label.
      if (end.x < left || end.x > right + 1 || end.y < top - 1 || end.y > bottom + 1) return;
      labels.push({ ds, x: end.x, y: end.y });
    });
    if (!labels.length) return;
    labels.sort((a, b) => a.y - b.y);
    const half = PROJECTED_LABEL_HEIGHT / 2;
    const centers = spreadLabels(labels.map((l) => l.y), PROJECTED_LABEL_HEIGHT, top + half, bottom - half);

    const { ctx } = c;
    const textColor = chartChromeColors().text;
    const textX = right + PROJECTED_LABEL_LEADER;
    ctx.save();
    ctx.font = PROJECTED_LABEL_FONT;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1.5;
    labels.forEach(({ ds, x, y }, i) => {
      ctx.globalAlpha = highlightedTeam && ds.teamName !== highlightedTeam ? 0.25 : 1;
      ctx.strokeStyle = ds.baseColor;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(Math.max(x, right), y);
      ctx.lineTo(textX - 8, centers[i]);
      ctx.lineTo(textX - 4, centers[i]);
      ctx.stroke();
      ctx.fillStyle = textColor;
      ctx.fillText(projectedLabelText(c, ds), textX, centers[i]);
    });
    ctx.restore();
  },
};

// The 1 Week and 1 Month ranges are short windows, so starting the axis at
// 0 would squash every line into the top of the chart — leave the bottom
// to Chart.js there, which fits it to the lowest *shown* point in the
// window (so it also tightens up when comparing a subset of teams, and
// rises as old days slide out of the window). Season and Projected keep
// the axis anchored at 0 so the season's overall growth reads honestly.
function yAxisMin(range) {
  return range === "week" || range === "month" ? undefined : 0;
}

async function renderChart(season) {
  const myToken = ++renderToken;
  // Only the very first render of a page load can get the intro, and only
  // when the site is being opened fresh (see shouldPlayIntro).
  const playIntro = !introConsumed && shouldPlayIntro(document.referrer, currentNavigationType(), location.href);
  introConsumed = true;

  // The range picker (including "Projected") only makes sense for the
  // season currently being played — hide it for past seasons and
  // always show their full history instead.
  const seasons = getPoolSeasons();
  const isCurrentSeason = season === seasons[seasons.length - 1];
  chartControls.hidden = !isCurrentSeason;
  if (!isCurrentSeason) rangeSelect.value = "season";

  const allEntries = (historyData[season] || []).slice().sort((a, b) => a.date.localeCompare(b.date));

  // No persisted entry for today yet (see fetchLiveEntry) — add a live
  // one computed the same way the Standings table is, so today's
  // in-progress totals show up without waiting for tonight's snapshot.
  if (isCurrentSeason && !allEntries.some((e) => e.date === todayDateString())) {
    const liveEntry = await fetchLiveEntry(season).catch(() => null);
    if (myToken !== renderToken) return; // a newer render call already took over
    // A live point that falls well below the last saved day is bad data
    // (see findScoreDrops) — the chart just leaves it off.
    const lastSaved = allEntries[allEntries.length - 1];
    const suspect = liveEntry && lastSaved && findScoreDrops(scoresByTeam(lastSaved.standings), scoresByTeam(liveEntry.standings)).length;
    if (liveEntry && !suspect) {
      allEntries.push(liveEntry);
      allEntries.sort((a, b) => a.date.localeCompare(b.date));
    }
  }

  const entries = filterByRange(allEntries, rangeSelect.value);

  if (entries.length < 2) {
    chartCanvas.hidden = true;
    chartHint.hidden = true;
    chartZoom.hidden = true;
    projectionNote.hidden = true;
    chartStatus.hidden = false;
    chartStatus.classList.remove("loading-pulse");
    if (allEntries.length === 0) {
      chartStatus.textContent = "No history yet for this season — check back after the first daily snapshot.";
    } else if (allEntries.length === 1) {
      chartStatus.textContent = "Only one day of history so far — check back tomorrow for a trend line.";
    } else {
      chartStatus.textContent = "Not enough history in this range yet — try a wider range.";
    }
    if (chart) {
      chart.destroy();
      chart = null;
      chartViewKey = null;
    }
    return;
  }

  // "Days since the first displayed point" — the numeric x-scale value
  // powering real, proportional time spacing (see formatDayOffset).
  const baseTime = new Date(entries[0].date).getTime();
  const dayOffset = (dateStr) => (new Date(dateStr).getTime() - baseTime) / DAY_MS;

  const teamNames = [...new Set(entries.flatMap((e) => e.standings.map((s) => s.team)))];

  const datasets = await Promise.all(teamNames.map(async (team, i) => {
    // A team no longer in the season's list (e.g. dropped from teams.js
    // after it appears in older snapshots) falls back to a position-based color.
    const color = getTeamColor(season, team) || TEAM_COLORS[i % TEAM_COLORS.length];
    const dataset = {
      label: team,
      data: entries.map((e) => {
        const found = e.standings.find((s) => s.team === team);
        return { x: dayOffset(e.date), y: found ? found.score : null };
      }),
      borderColor: color,
      backgroundColor: color,
      spanGaps: true,
      tension: 0.2,
      teamName: team,
      baseColor: color,
    };

    // Just the lines, with no dot on every day (it clutters them) — only the
    // end of each is marked: its logo, or a dot for a team without one.
    // Hovering still picks out the nearest day: the dot appears and the
    // tooltip shows, which is what the wider hit radius is for.
    const lastIndex = dataset.data.length - 1;
    dataset.pointRadius = dataset.data.map((_, idx) => (idx === lastIndex ? 3 : 0));
    dataset.pointHitRadius = 8;

    const logoSrc = getTeamLogo(season, team);
    const logo = logoSrc ? await loadLogo(logoSrc) : null;
    if (logo) {
      dataset.pointStyle = dataset.data.map((_, idx) => (idx === lastIndex ? logo : "circle"));
      dataset.pointRadius = dataset.data.map((_, idx) => (idx === lastIndex ? LAST_POINT_RADIUS : 0));
    }

    return dataset;
  }));

  // Season/range changed again while logos were loading — a newer call
  // to renderChart already took over, so drop this now-stale result.
  if (myToken !== renderToken) return;

  let addedProjection = false;
  if (isCurrentSeason && rangeSelect.value === "projected") {
    // Needs the NHL schedule and the pool teams' current players; without
    // either, only the real lines are shown.
    const schedule = buildScheduleIndex(season);
    const poolPlayers = schedule ? await fetchPoolProjectionPlayers(season, schedule).catch(() => null) : null;
    if (myToken !== renderToken) return;
    const projectionDatasets = schedule && poolPlayers
      ? buildProjectionDatasets(entries, teamNames, datasets, schedule, poolPlayers)
      : [];
    if (projectionDatasets.length) {
      addedProjection = true;
      datasets.push(...projectionDatasets);
    }
  }

  chartStatus.hidden = true;
  chartCanvas.hidden = false;
  chartHint.hidden = false;
  // No buttons if the zoom plugin didn't load (the chart just isn't zoomable).
  chartZoom.hidden = !zoomPluginLoaded();
  projectionNote.hidden = !addedProjection;

  // The trade deadline's line (the plugin skips it when it's outside the
  // range). The note under the chart only comes with the Projected range.
  // (getTradeDeadline / formatDeadlineParts come from teams.js / deadline.js —
  // checked in case a browser pairs a cached older copy of one with this file.)
  const canMarkDeadline = typeof getTradeDeadline === "function" && typeof formatDeadlineParts === "function";
  const deadline = canMarkDeadline ? getTradeDeadline(season) : null;
  const deadlineParts = deadline ? formatDeadlineParts(deadline) : null;
  const deadlineOpts = deadline
    ? { x: dayOffset(easternDate(deadline)), label: `Trade deadline · ${deadlineParts.day.split(", ")[1]}` }
    : { x: null };
  projectionNote.textContent = deadline && rangeSelect.value === "projected"
    ? `${PROJECTION_NOTE} The amber line marks the trade deadline (${deadlineParts.day} at ${deadlineParts.time}).`
    : PROJECTION_NOTE;

  const chromeColors = chartChromeColors();

  if (chart) {
    intro = null; // a render landing mid-intro just shows the chart as it is
    // Update the existing instance instead of destroy+recreate — a brand
    // new Chart animates every point growing up from the axis baseline,
    // which on every poll made the whole line flash down to 0 and back.
    // Chart.js also keys each point's prior animated position off the
    // dataset *object identity* at that index, so handing it a fresh
    // object (even with identical values) still triggers that same
    // from-baseline animation — mutating the existing objects in place
    // (matched by label) keeps the identity so it animates from each
    // point's actual previous position instead.
    const existingByLabel = new Map(chart.data.datasets.map((d) => [d.label, d]));
    chart.data.datasets = datasets.map((desired) => {
      const existing = existingByLabel.get(desired.label);
      if (!existing) return desired;
      Object.assign(existing, desired);
      return existing;
    });
    // A projection line created by this render (the range just switched to
    // Projected) starts out visible — make it follow its team instead, so a
    // comparison in progress (see the legend's onClick) isn't undone.
    chart.data.datasets.forEach((ds, i) => {
      if (ds.projectionFor !== undefined) chart.setDatasetVisibility(i, chart.isDatasetVisible(ds.projectionFor));
    });
    chart.options.plugins.tradeDeadline = deadlineOpts;
    chart.options.plugins.tooltip.callbacks.title = (items) =>
      items.length ? formatDayOffset(baseTime, items[0].parsed.x) : "";
    chart.options.plugins.legend.labels.color = chromeColors.text;
    chart.options.scales.x.ticks.color = chromeColors.muted;
    chart.options.scales.x.ticks.callback = (value) => formatDayOffset(baseTime, value);
    chart.options.scales.x.grid.color = chromeColors.border;
    const viewKey = `${season}|${rangeSelect.value}`;
    if (viewKey !== chartViewKey && chart.resetZoom) chart.resetZoom("none");
    chartViewKey = viewKey;
    // The plugin zooms by setting the scale's min/max, so leave the bottom
    // of the axis alone while zoomed.
    if (!(chart.isZoomedOrPanned && chart.isZoomedOrPanned())) {
      chart.options.scales.y.min = yAxisMin(rangeSelect.value);
    }
    chart.options.scales.y.ticks.color = chromeColors.muted;
    chart.options.scales.y.grid.color = chromeColors.border;
    chart.update();
    syncZoomButtons();
    if (highlightedTeam) applyLineHighlight();
    return;
  }

  // Set before the chart exists so even its first paint is clipped to
  // nothing — the axes show, then the lines sweep in (see introPlugin).
  const outro = playIntro ? buildIntroOutro(entries, teamNames) : [];
  intro = playIntro
    ? {
        start: performance.now(),
        span: dayOffset(entries[entries.length - 1].date),
        events: buildIntroEvents(entries, teamNames, dayOffset),
        outro,
        outroMs: Math.max(0, ...outro.map((o) => o.delay)) + OUTRO_MOOD_MS,
      }
    : null;

  chart = new Chart(chartCanvas, {
    type: "line",
    data: { datasets },
    plugins: [introPlugin, tradeDeadlinePlugin, headEdgePlugin, projectedTotalsPlugin],
    options: {
      // Chart.js's own creation animation grows every point up from the
      // axis — off here (the intro replaces it, and a chart re-created
      // later, e.g. after a too-short range, shouldn't replay anything).
      // Switched back on right after construction (below) so later
      // in-place updates still glide.
      animation: false,
      responsive: true,
      // Without this, Chart.js holds a fixed 2:1 aspect ratio — on a
      // narrow (mobile) width that caps the canvas well short of the
      // container's actual height, leaving dead space below the chart.
      maintainAspectRatio: false,
      onHover: onChartHover,
      plugins: {
        tradeDeadline: deadlineOpts,
        // Never zooms or pans past the data, and the wheel needs Ctrl (a
        // trackpad pinch counts) so scrolling the page over the chart still works.
        zoom: {
          limits: {
            x: { min: "original", max: "original", minRange: 1 },
            y: { min: "original", max: "original", minRange: 5 },
          },
          pan: { enabled: true, mode: "xy", onPanComplete: syncZoomButtons },
          zoom: {
            wheel: { enabled: true, modifierKey: "ctrl" },
            pinch: { enabled: true },
            mode: "xy",
            onZoomComplete: syncZoomButtons,
          },
        },
        tooltip: {
          callbacks: {
            title: (items) => (items.length ? formatDayOffset(baseTime, items[0].parsed.x) : ""),
          },
        },
        legend: {
          labels: {
            color: chromeColors.text,
            // Projection datasets ride along with their team's real
            // dataset (see onClick below) — they don't need their own
            // legend entry too.
            filter: (legendItem, data) => !data.datasets[legendItem.datasetIndex].isProjection,
            // Legend follows dataset draw `order` by default, which the
            // hover highlight changes (to bring a line to the front) —
            // this keeps the legend itself from reshuffling on hover.
            sort: (a, b) => a.datasetIndex - b.datasetIndex,
          },
          // Default Chart.js behavior just toggles one line at a time.
          // This is built for comparing teams instead: with everyone
          // shown, a click isolates that team; after that, clicking
          // another team adds it, clicking a shown team removes it, and
          // removing the last one (clicking the only team shown) brings
          // everyone back. A team's dashed projection, if any, follows it.
          // No modifier keys, so it works the same by tap on a phone.
          onClick: (evt, legendItem, legend) => {
            const target = legend.chart;
            const groupOf = (i) => {
              const ds = target.data.datasets[i];
              return ds.projectionFor !== undefined ? ds.projectionFor : i;
            };
            // A group's id is its real dataset's index, so that's the one
            // to ask about visibility.
            const groups = [...new Set(target.data.datasets.map((_, i) => groupOf(i)))];
            const shown = new Set(groups.filter((g) => target.isDatasetVisible(g)));
            const clicked = groupOf(legendItem.datasetIndex);

            let next;
            if (shown.size === groups.length) next = new Set([clicked]); // everyone shown -> isolate
            else if (!shown.has(clicked)) next = new Set([...shown, clicked]); // add to the comparison
            else if (shown.size === 1) next = new Set(groups); // the last one -> everyone
            else next = new Set([...shown].filter((g) => g !== clicked)); // remove from the comparison

            target.data.datasets.forEach((_, i) => target.setDatasetVisibility(i, next.has(groupOf(i))));
            target.update();
          },
        },
      },
      scales: {
        // A linear (not category) scale so the gap between two points
        // reflects the actual number of days between them, rather than
        // every point being spaced evenly regardless of date.
        x: {
          type: "linear",
          // precision: 0 keeps auto-picked tick steps whole numbers of
          // days — otherwise a fractional step (e.g. every half day, on a
          // short-enough range) rounds through formatDayOffset to the
          // same calendar date twice in a row.
          ticks: { color: chromeColors.muted, precision: 0, callback: (value) => formatDayOffset(baseTime, value) },
          grid: { color: chromeColors.border },
        },
        // precision: 0 keeps auto-picked tick steps whole numbers — points
        // are always integers, so a fractional step (e.g. while every
        // score is still 0 before the season starts) just looks odd.
        y: {
          min: yAxisMin(rangeSelect.value),
          // A little headroom under the lowest line when the bottom is
          // auto-fitted — but scores can't be negative, so never below 0
          // (the grace would otherwise carry a line sitting at 0 under it,
          // and the nice-number tick rounding can reach lower still).
          grace: "5%",
          afterBuildTicks: (scale) => {
            if (scale.min >= 0) return;
            scale.ticks = scale.ticks.filter((t) => t.value >= 0);
            scale.min = 0;
          },
          // Zooming leaves the axis ends at fractional scores — those two
          // edge ticks get no label rather than "229.4".
          ticks: { color: chromeColors.muted, precision: 0, callback: (value) => (Number.isInteger(value) ? value : "") },
          grid: { color: chromeColors.border },
        },
      },
    },
  });

  // Back to Chart.js's default animation settings for everything after
  // this first paint (range changes, polls and legend clicks glide).
  chart.options.animation = {};
  chartViewKey = `${season}|${rangeSelect.value}`;
  syncZoomButtons();
  if (intro) {
    intro.start = performance.now();
    runIntro(chart);
  }
}

async function initHistory() {
  try {
    historyData = await fetch(HISTORY_URL).then((r) => r.json());
  } catch {
    historyData = {};
  }
  // Optional: without it the projection assumes a game every day.
  scheduleData = await fetch(SCHEDULE_URL).then((r) => (r.ok ? r.json() : null)).catch(() => null);

  renderChart(seasonSelect.value);
  seasonSelect.addEventListener("change", () => renderChart(seasonSelect.value));
  rangeSelect.addEventListener("change", () => renderChart(seasonSelect.value));

  // Get the Projected range's extra data ready in the background, so
  // switching to it is instant: the pace file and the injury report (both
  // cached once loaded). Static file + ESPN only — never the Worker, so this
  // costs nothing against its limits for visitors who never open Projected.
  setTimeout(() => {
    const seasons = getPoolSeasons();
    if (document.visibilityState !== "visible" || seasonSelect.value !== seasons[seasons.length - 1]) return;
    loadPaceFile();
    fetchInjuries();
  }, 3000);
  // Chart.js colors are baked into the chart at construction time, so a
  // theme flip needs an explicit re-render to pick up the new palette.
  window.addEventListener("themechange", () => renderChart(seasonSelect.value));

  // Keeps today's live placeholder point (see fetchLiveEntry) moving as
  // new results come in — POLL_INTERVAL_MS is standings.js's, already
  // declared in this same shared (non-module) script scope.
  setInterval(() => {
    if (document.visibilityState === "visible") renderChart(seasonSelect.value);
  }, POLL_INTERVAL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") renderChart(seasonSelect.value);
  });
}

initHistory();
