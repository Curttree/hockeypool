const statusEl = document.getElementById("status");
const seasonSelect = document.getElementById("season");
const table = document.getElementById("standings-table");
const tbody = table.querySelector("tbody");
const tonightHeader = document.getElementById("tonight-header");

function formatSeasonLabel(seasonId) {
  const start = seasonId.slice(0, 4);
  const end = seasonId.slice(4);
  return `${start}-${end}`;
}

// A team costing more than this (prior-season points, traded-away
// players left out — see computeTeamCost in teams.js) gets flagged on
// the Standings page, in case the pool enforces a salary-cap-style limit.
const COST_WARNING_THRESHOLD = 1000;

// `tonightDate` (see tonightDateFor) is the night whose points get tallied
// into each team's `tonight` — left null, so is every team's `tonight`,
// when there's no night to show.
function computeStandings(season, teams, roster, previousRoster, tonightDate = null) {
  const rosterIndex = buildRosterIndex(roster);
  const previousRosterIndex = buildRosterIndex(previousRoster);

  const results = teams
    .map((team) => {
      let score = 0;
      let tonight = tonightDate ? 0 : null;
      const missing = [];
      const ambiguous = [];
      // Each credited player's own goals/assists/points, kept alongside
      // the team's summed score — lets renderStandings later diff against
      // the previous poll to describe *what* caused a score increase
      // (see describeScoreChange), not just that it happened.
      const playerBreakdown = [];
      team.players.forEach((entry) => {
        const name = playerName(entry);
        const tradeInfo = getTradeInfo(season, team.name, name);

        // A frozen exit snapshot doesn't need a live lookup at all, so
        // an ambiguous name elsewhere in the league can't affect it.
        if (tradeInfo.tradedOut) {
          const stats = creditedStats(tradeInfo, null);
          score += stats.points;
          playerBreakdown.push({ name, ...stats });
          return;
        }

        const { player, ambiguous: isAmbiguous } = resolvePlayer(
          rosterIndex, name, playerTeamHint(entry), playerPositionHint(entry), playerIdHint(entry)
        );

        if (isAmbiguous) {
          ambiguous.push(name);
          return;
        }

        const credited = creditedStats(tradeInfo, player);
        if (credited) {
          score += credited.points;
          playerBreakdown.push({ name, ...credited });
          // Traded away is handled above (frozen, so nothing new tonight).
          const night = tonightDate && player && player.byDate && player.byDate[tonightDate];
          if (night) tonight += night.points;
        } else if (!existsInRoster(previousRosterIndex, entry)) {
          // No stats yet is fine for anyone who was around last season;
          // only flag names we can't find in either.
          missing.push(name);
        }
      });
      const cost = computeTeamCost(season, team, previousRosterIndex);
      const activeCount = countActivePlayers(season, team);
      return { name: team.name, score, tonight, missing, ambiguous, cost, activeCount, playerBreakdown };
    })
    .sort((a, b) => b.score - a.score);

  // Standard competition ranking ("1, 1, 3, 4…") — teams tied on score
  // share the same rank, and the next distinct score picks up at the
  // count of teams ahead of it rather than simply the next integer.
  results.forEach((team, i) => {
    team.rank = i > 0 && team.score === results[i - 1].score ? results[i - 1].rank : i + 1;
  });

  return results;
}

// ---- "Tonight" column ---------------------------------------------------
// Points each team gained in the current night's games. Shown once the
// night's first game has started, and kept up after the games end — until
// the nightly snapshot lands, at which point the recap banner (recap.js)
// reports that same night and this column steps aside until the next
// night's first game starts.

// (What counts as "the current night" — currentNightDate, in common.js — is
// shared with the recap and the team page's "Last Night" column.)

// The saved daily snapshots (what the recap banner is built from), fetched
// at most every 10 minutes — the file only changes once a day — and shared by
// everything that asks while a fetch is under way. loadAndRender asks for it
// as the page starts, in parallel with the roster, so it's already here by
// the time "Tonight" needs it. A failed fetch isn't remembered.
const SNAPSHOT_HISTORY_URL = "data/standings-history.json";
const SNAPSHOT_DATE_TTL_MS = 10 * 60 * 1000;
let snapshotHistoryRequest = null;
let snapshotHistoryAt = 0;
let lastSnapshotDate = { season: null, date: null };

function fetchSnapshotHistory() {
  if (!snapshotHistoryRequest || Date.now() - snapshotHistoryAt > SNAPSHOT_DATE_TTL_MS) {
    snapshotHistoryAt = Date.now();
    const request = fetch(SNAPSHOT_HISTORY_URL).then((r) => r.json());
    snapshotHistoryRequest = request;
    request.catch(() => {
      if (snapshotHistoryRequest === request) snapshotHistoryRequest = null;
    });
  }
  return snapshotHistoryRequest;
}

// The date of the most recent daily snapshot. A failed fetch keeps the last
// known value.
async function latestSnapshotDate(season) {
  try {
    const history = await fetchSnapshotHistory();
    const dates = (history[season] || []).map((e) => e.date).sort();
    lastSnapshotDate = { season, date: dates.length ? dates[dates.length - 1] : null };
  } catch {
    // keep what we had
  }
  return lastSnapshotDate.season === season ? lastSnapshotDate.date : null;
}

// While the real numbers load after an instant paint (see paintInstant), the
// Tonight column — if tonight's games should be under way — shows bouncing dots
// in place of values, and the team faces "think". Without that the column
// would pop in once the data arrives and shove everything right.
let tonightLoading = false;
// Whether the last render was showing those placeholders, so the values that
// replace them can fade in.
let lastRenderLoadingTonight = false;
const TONIGHT_SHOWN_KEY = "nhl-points-tonight-shown";

// Which night the Tonight column was last on screen for (null when it
// wasn't), so the next visit that night knows to expect it.
function rememberTonightShown(night) {
  try {
    if (night) localStorage.setItem(TONIGHT_SHOWN_KEY, night);
    else localStorage.removeItem(TONIGHT_SHOWN_KEY);
  } catch {
    // ignore (storage disabled)
  }
}

// Whether tonight's numbers should be there once the data arrives. Either the
// column was showing the last time this browser rendered tonight, or the
// games seen on the last live fetch include one whose start time has passed.
// A first visit of the night (nothing saved) can't tell, and the column then
// grows in (see renderStandings) instead.
function expectingTonight() {
  const night = currentNightDate();
  try {
    if (localStorage.getItem(TONIGHT_SHOWN_KEY) === night) return true;
  } catch {
    // ignore (storage disabled)
  }
  const saved = loadLiveWindow();
  if (!saved || saved.currentDate !== night) return false;
  const now = Date.now();
  return (saved.games || []).some((g) => g.state !== "FUT" || (g.startTimeUTC && Date.parse(g.startTimeUTC) <= now));
}

// The loading placeholders become dashes (the data didn't come) and the faces
// stop thinking.
function stopTonightLoading() {
  tonightLoading = false;
  lastRenderLoadingTonight = false;
  table.classList.remove("is-thinking");
  tbody.querySelectorAll("td.tonight.is-loading").forEach((td) => {
    td.classList.remove("is-loading");
    td.textContent = "—";
  });
}

// The night to tally into the "Tonight" column, or null when it shouldn't
// show: no game of the current night has started yet (the live data lists
// a player under a night from the moment that game starts, even at 0
// points), or the latest snapshot already covers the night.
async function tonightDateFor(season, roster) {
  const night = currentNightDate();
  if (!roster.some((p) => p.byDate && p.byDate[night])) return null;
  const snapshot = await latestSnapshotDate(season);
  return snapshot && snapshot >= night ? null : night;
}

// Gold/silver/bronze medal badge for the top 3 ranks — a flat colored
// disc with the number in a darker shade of the same hue, so it reads
// clearly against either a light or dark table background regardless
// of which theme is active (the badge's own colors provide the contrast,
// not the page's).
const MEDAL_STYLES = {
  1: { fill: "#f5c518", ring: "#c99a00", text: "#5c4400", label: "1st place" },
  2: { fill: "#c9ccd1", ring: "#9a9ea6", text: "#44474d", label: "2nd place" },
  3: { fill: "#d7883f", ring: "#a85f22", text: "#4a2c0d", label: "3rd place" },
};

function rankBadge(rank) {
  const s = MEDAL_STYLES[rank];
  if (!s) return null;
  return `<svg class="rank-medal" viewBox="0 0 32 32" width="26" height="26" role="img" aria-label="${s.label}">
    <circle cx="16" cy="16" r="14" fill="${s.fill}" stroke="${s.ring}" stroke-width="2"/>
    <text x="16" y="21" font-family="Arial, sans-serif" font-size="15" font-weight="700" fill="${s.text}" text-anchor="middle">${rank}</text>
  </svg>`;
}

// Wraps either the medal or a plain number in the same fixed-size box, so
// every row's rank cell is the same height and everything lines up —
// without it, rows 1-3 (26px icon) are taller than the rest (just text)
// and the whole column looks unevenly spaced.
function rankCell(rank, shine) {
  return `<span class="rank-value${shine ? " medal-shine" : ""}">${rankBadge(rank) || rank}</span>`;
}

// How long the score-flash highlight (and its event caption row, if any)
// stays on screen — kept in sync with the animation duration in style.css
// so the caption row is removed right as the highlight finishes fading.
const SCORE_FLASH_MS = 4000;

// Each team's score as of the last render — compared against on the next
// one so a row that just went up can get a brief flash (see renderStandings
// below). Reset to null whenever the season changes, so switching seasons
// never flashes rows that just happen to share a name.
let previousScores = null;

// Each team's per-player goals/assists as of the last render, keyed by
// "<team>::<player>" — compared on the next render (see
// describeScoreChange) to caption a flashing row with what actually
// happened, e.g. "Goal - Auston Matthews". Reset alongside previousScores.
let previousPlayerStats = null;

// Describes what changed for a team whose score just went up, by finding
// which of its players' goals/assists increased since the last render —
// { text, goals, assists }, where text is e.g. "Goal - Auston Matthews" or
// "Goal - Matthews, Assist - Hyman" if more than one contributed between
// polls, and goals/assists are the totals (they pick the row's goal-lamp
// vs assist highlight). Null if there's nothing to compare against yet,
// or (shouldn't normally happen) no player accounts for the change.
function describeScoreChange(team) {
  if (!previousPlayerStats) return null;
  const parts = [];
  let goals = 0, assists = 0;
  (team.playerBreakdown || []).forEach((p) => {
    const prev = previousPlayerStats.get(`${team.name}::${p.name}`);
    if (!prev) return;
    const deltaGoals = p.goals - prev.goals;
    const deltaAssists = p.assists - prev.assists;
    if (deltaGoals > 0) parts.push(`Goal${deltaGoals > 1 ? ` x${deltaGoals}` : ""} - ${p.name}`);
    if (deltaAssists > 0) parts.push(`Assist${deltaAssists > 1 ? ` x${deltaAssists}` : ""} - ${p.name}`);
    goals += Math.max(0, deltaGoals);
    assists += Math.max(0, deltaAssists);
  });
  return parts.length ? { text: parts.join(", "), goals, assists } : null;
}

// ---- Score effects ------------------------------------------------------

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// Counts a score cell up from `from` to `to` (ease-out, longer for bigger
// jumps but capped), then gives the number a little pop. Instant when the
// user prefers reduced motion.
function animateScoreCount(el, from, to) {
  if (prefersReducedMotion() || from === to) {
    el.textContent = to.toLocaleString();
    return;
  }
  const duration = Math.min(1500, 400 + 120 * Math.abs(to - from));
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = Math.round(from + (to - from) * eased).toLocaleString();
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      el.classList.remove("score-pop");
      void el.offsetWidth; // restarts the pop if it was already applied
      el.classList.add("score-pop");
    }
  };
  requestAnimationFrame(step);
}

// Row highlight driven by hovering the chart (see history.js
// linkTeamHighlight) — kept here so it survives the tbody rebuild every
// render does. `color` is that team's line color on the chart.
let linkedRow = null; // { name, color } or null

function setLinkedRow(name, color) {
  linkedRow = name ? { name, color } : null;
  applyLinkedRow();
}

function applyLinkedRow() {
  tbody.querySelectorAll("tr.row-linked").forEach((tr) => tr.classList.remove("row-linked"));
  if (!linkedRow) return;
  const tr = [...tbody.querySelectorAll("tr[data-team]")].find((row) => row.dataset.team === linkedRow.name);
  if (!tr) return;
  tr.classList.add("row-linked");
  tr.style.setProperty("--link-color", linkedRow.color || "var(--accent)");
}

// Hovering a standings row highlights that team's line on the chart (and
// vice versa — see history.js). history.js loads after this file, so it's
// looked up at event time rather than referenced directly.
tbody.addEventListener("mouseover", (e) => {
  const tr = e.target.closest("tr[data-team]");
  if (tr && typeof linkTeamHighlight === "function") linkTeamHighlight(tr.dataset.team);
});
tbody.addEventListener("mouseleave", () => {
  if (typeof linkTeamHighlight === "function") linkTeamHighlight(null);
});

// Records each visible row's current position (keyed by team name, so it
// survives the full tbody rebuild every render does). Called before that
// rebuild; the positions are then used afterward to animate any row that
// ended up somewhere new — the "FLIP" technique (First/Last/Invert/Play).
function captureRowPositions() {
  const positions = new Map();
  tbody.querySelectorAll("tr").forEach((tr) => {
    const name = tr.querySelector(".team-name a")?.textContent;
    if (name) positions.set(name, tr.getBoundingClientRect().top);
  });
  return positions;
}

// Slides each row from where it used to be to its freshly-rendered
// position, rather than letting a reorder just jump straight there.
function animateRowReorder(oldPositions) {
  tbody.querySelectorAll("tr").forEach((tr) => {
    const name = tr.querySelector(".team-name a")?.textContent;
    if (!name || !oldPositions.has(name)) return;
    const delta = oldPositions.get(name) - tr.getBoundingClientRect().top;
    if (Math.abs(delta) < 1) return;

    tr.style.transition = "none";
    tr.style.transform = `translateY(${delta}px)`;
    // Two rAFs, not one — lets the browser actually paint the starting
    // (offset) position first, so the transition below has something to
    // animate from instead of jumping straight to the end state.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        tr.style.transition = "transform 400ms ease";
        tr.style.transform = "";
      });
    });
    tr.addEventListener("transitionend", () => { tr.style.transition = ""; }, { once: true });
  });
}

// ---- Rank-change moods ----------------------------------------------
// A team's logo briefly looks happy (hop + sparkle) after moving up the
// standings, or sad (droop + tear) after moving down. Pure CSS
// animations on the existing logo image (see .mood-happy/.mood-sad in
// style.css) — no extra artwork needed.

// Kept in sync with the longest mood animation in style.css, so the
// classes/effects are cleaned up right as it finishes.
const MOOD_MS = 3000;
// Each browser remembers the ranks it last showed (per season), so a
// returning visitor's logos react only to what changed since *their* last
// look. localStorage can be missing or blocked (private windows, etc.) —
// that just means no moods, never a broken page.
// (v2: browsers that loaded the site while the NHL's 100-row cap cut every
// roster short saved the wrong standings and ranks — see fetchPlayersPaged in
// common.js — so those entries are left behind.)
const RANKS_CACHE_KEY_PREFIX = "hockeypool-ranks:v2:";

function loadCachedRanks(season) {
  try {
    const raw = localStorage.getItem(RANKS_CACHE_KEY_PREFIX + season);
    return raw ? new Map(Object.entries(JSON.parse(raw))) : null;
  } catch {
    return null;
  }
}

function saveCachedRanks(season, ranks) {
  if (typeof previewMode !== "undefined" && previewMode) return; // never save ?preview-fx's made-up ranks
  try {
    localStorage.setItem(RANKS_CACHE_KEY_PREFIX + season, JSON.stringify(Object.fromEntries(ranks)));
  } catch {
    // ignore (storage full/disabled)
  }
}

// Each team's rank as of the last render, for spotting live rank changes
// between polls. Reset alongside previousScores.
let previousRanks = null;

// What a fresh load compares against for the crown hand-off (see
// prepareCrownHandoff): this browser's last-seen ranks, handed from
// loadAndRender to the render it triggers. Null on a first visit.
let pendingRankBaseline = null;

// Team name -> { mood: "happy" | "sad", from, to } for every team whose
// rank differs between `baseline` and `current` (teams missing from
// either are skipped).
function rankMoods(baseline, current) {
  const moods = new Map();
  if (!baseline) return moods;
  current.forEach((to, name) => {
    const from = baseline.get(name);
    if (from === undefined || from === to) return;
    moods.set(name, { mood: to < from ? "happy" : "sad", from, to });
  });
  return moods;
}

// Plays each team's mood animation on its logo in the rendered table.
function playMoods(moods) {
  if (!moods.size) return;
  tbody.querySelectorAll("tr").forEach((tr) => {
    const name = tr.querySelector(".team-name a")?.textContent;
    const wrap = tr.querySelector(".team-logo-wrap");
    const change = name && moods.get(name);
    if (!wrap || !change) return;

    const spots = Math.abs(change.to - change.from);
    wrap.title = `${change.mood === "happy" ? "▲ Up" : "▼ Down"} ${spots} spot${spots > 1 ? "s" : ""} (was #${change.from})`;
    const fx = document.createElement("span");
    fx.className = "mood-fx";
    fx.setAttribute("aria-hidden", "true");
    fx.textContent = change.mood === "happy" ? "✨" : "💧";
    wrap.appendChild(fx);
    wrap.classList.add(`mood-${change.mood}`);
    setTimeout(() => {
      wrap.classList.remove(`mood-${change.mood}`);
      fx.remove();
    }, MOOD_MS);
  });
}

// Tonight moods: once tonight's totals are on screen, the team with the best
// night so far perks up (a little hop and a sparkle) and the teams with the
// worst sigh (a deep breath, a slump and a puff) — once, and gently. Nothing
// plays if every team is level, and a team already playing a rank-change mood
// is left to that.
const TONIGHT_MOOD_DELAY_MS = 700; // after the numbers settle, and after the rank moods start
const TONIGHT_MOOD_MS = 2400; // keep in sync with the tonight-* animations in style.css

function playTonightMoods(standings) {
  const totals = standings.filter((t) => t.tonight != null).map((t) => t.tonight);
  if (totals.length < 2) return;
  const best = Math.max(...totals);
  const worst = Math.min(...totals);
  if (best === worst) return;

  tbody.querySelectorAll("tr").forEach((tr) => {
    const name = tr.querySelector(".team-name a")?.textContent;
    const wrap = tr.querySelector(".team-logo-wrap");
    const team = name && standings.find((t) => t.name === name);
    if (!wrap || !team || team.tonight == null || wrap.matches(".mood-happy, .mood-sad")) return;
    const mood = team.tonight === best ? "happy" : team.tonight === worst ? "sigh" : null;
    if (!mood) return;

    const fx = document.createElement("span");
    fx.className = "mood-fx";
    fx.setAttribute("aria-hidden", "true");
    fx.textContent = mood === "happy" ? "\u2728" : "\u{1F4A8}";
    wrap.appendChild(fx);
    wrap.classList.add(`tonight-${mood}`);
    setTimeout(() => {
      wrap.classList.remove(`tonight-${mood}`);
      fx.remove();
    }, TONIGHT_MOOD_MS);
  });
}

// ?preview-moods in the URL plays both moods on load (top half happy,
// bottom half sad) — for seeing the animations without waiting for a
// real rank change.
function previewMoods(standings) {
  const moods = new Map();
  const half = Math.ceil(standings.length / 2);
  standings.forEach((team, i) => {
    moods.set(team.name, i < half
      ? { mood: "happy", from: team.rank + 1, to: team.rank }
      : { mood: "sad", from: team.rank, to: team.rank + 1 });
  });
  return moods;
}

// ---- Crown hand-off -------------------------------------------------
// When the lead changes hands the crown doesn't just vanish from one logo
// and appear on another: it lifts off the old leader, arcs across the
// table and lands on the new one with a bounce and a little confetti.
// Same baselines as the rank moods (the previous poll's ranks, or on a
// fresh load this browser's last-seen ranks) — a new leader's logo hops
// and the old one droops at the same time (see playMoods).

const CROWN_FLIGHT_MS = 1000;
const CONFETTI_COLORS = ["#ffd24a", "#ff6fae", "#4ea1ff", "#5ee6a0", "#ffffff", "#ff8a3d"];

// The rank each team had in `baseline`, with the leader and runner-up
// swapped — what ?preview-crown pretends the last visit looked like.
function swapLeaderRanks(standings) {
  const ranks = new Map(standings.map((t) => [t.name, t.rank]));
  if (standings.length > 1) {
    ranks.set(standings[0].name, standings[1].rank);
    ranks.set(standings[1].name, 1);
  }
  return ranks;
}

// Called right after the table is rebuilt. If the crown changed hands
// since `baseline` it puts things in their "before" state straight away
// (the old leader's logo holding a crown, the new leader's hidden — so the
// table never flashes the crown in its new place) and returns a function
// that plays the flight; otherwise null. Does nothing for reduced motion,
// where the crown just shows up in its new place.
function prepareCrownHandoff(baseline, current) {
  if (!baseline || prefersReducedMotion()) return null;

  const rows = [...tbody.querySelectorAll("tr[data-team]")];
  const newCrowns = rows
    .filter((tr) => tr.querySelector(".leader-crown") && baseline.get(tr.dataset.team) !== 1)
    .map((tr) => tr.querySelector(".leader-crown"));
  const oldLeaderRow = rows.find((tr) => baseline.get(tr.dataset.team) === 1 && current.get(tr.dataset.team) !== 1);
  const oldWrap = oldLeaderRow && oldLeaderRow.querySelector(".team-logo-wrap");
  if (!newCrowns.length || !oldWrap) return null;

  // The crown the old leader is still wearing, until it takes off.
  const held = document.createElement("span");
  held.className = "leader-crown";
  held.setAttribute("aria-hidden", "true");
  held.textContent = "👑";
  oldWrap.appendChild(held);
  newCrowns.forEach((crown) => { crown.style.visibility = "hidden"; });

  const centerOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2 + window.scrollX, y: r.top + r.height / 2 + window.scrollY };
  };

  return function playCrownHandoff() {
    // A render landed first (a poll, the tab regaining focus) and replaced
    // these rows: the fresh table already shows the crown where it belongs.
    if (!document.contains(held)) {
      newCrowns.forEach((crown) => { crown.style.visibility = ""; });
      return;
    }
    const from = centerOf(held);
    held.remove();

    newCrowns.forEach((crown) => {
      if (!document.contains(crown)) return;
      const to = centerOf(crown);
      const dx = to.x - from.x;
      const dy = to.y - from.y;

      const flier = document.createElement("span");
      flier.className = "crown-flier";
      flier.setAttribute("aria-hidden", "true");
      flier.textContent = "👑";
      flier.style.left = `${from.x}px`;
      flier.style.top = `${from.y}px`;
      document.body.appendChild(flier);

      // An arc rather than a straight line: up and over, swelling at the
      // top of it, then settling back to its resting size and tilt.
      const at = (px, py, rot, scale) =>
        `translate(-50%, -50%) translate(${px}px, ${py}px) rotate(${rot}deg) scale(${scale})`;
      const lift = Math.min(70, 30 + Math.abs(dy) * 0.5);
      const flight = flier.animate(
        [
          { transform: at(0, 0, -12, 1), offset: 0 },
          { transform: at(dx * 0.1, -10, -25, 1.3), offset: 0.12 },
          { transform: at(dx * 0.5, dy * 0.5 - lift, 12, 2), offset: 0.5 },
          { transform: at(dx * 0.9, dy * 0.9 - 6, -8, 1.4), offset: 0.88 },
          { transform: at(dx, dy, -12, 1), offset: 1 },
        ],
        { duration: CROWN_FLIGHT_MS, easing: "cubic-bezier(0.45, 0, 0.3, 1)" }
      );
      flight.onfinish = () => {
        flier.remove();
        crown.style.visibility = "";
        crown.classList.add("crown-land");
        setTimeout(() => crown.classList.remove("crown-land"), 600);
        crownConfetti(to.x, to.y);
      };
    });
  };
}

// A short burst of confetti thrown up from (x, y) in page coordinates.
function crownConfetti(x, y) {
  for (let i = 0; i < 16; i++) {
    const bit = document.createElement("span");
    bit.className = "confetti-bit";
    bit.setAttribute("aria-hidden", "true");
    bit.style.left = `${x}px`;
    bit.style.top = `${y}px`;
    bit.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    document.body.appendChild(bit);

    // Fanned out above the crown (-160° to -20°), then pulled down.
    const angle = (-160 + Math.random() * 140) * (Math.PI / 180);
    const distance = 26 + Math.random() * 44;
    const px = Math.cos(angle) * distance;
    const py = Math.sin(angle) * distance;
    const spin = (Math.random() - 0.5) * 720;
    const drift = bit.animate(
      [
        { transform: "translate(-50%, -50%) rotate(0deg)", opacity: 1 },
        { transform: `translate(calc(-50% + ${px}px), calc(-50% + ${py}px)) rotate(${spin / 2}deg)`, opacity: 1, offset: 0.45 },
        { transform: `translate(calc(-50% + ${px * 1.2}px), calc(-50% + ${py + 38}px)) rotate(${spin}deg)`, opacity: 0 },
      ],
      { duration: 800 + Math.random() * 300, easing: "ease-out" }
    );
    drift.onfinish = () => bit.remove();
  }
}

// ?preview-fx in the URL demos the live-game effects without waiting
// for real games: shortly after the real standings render, a made-up
// update arrives — the second-placed team's first two players get a goal
// and an assist, the third's first player an assist — and goes through
// the exact same scoring/ranking/render path a real poll would (count-up,
// goal lamp, captions, rows sliding into their new order, medals, crown,
// rank moods). The chart's live point and the recap banner use the same
// made-up numbers. While previewing, the page stops polling (so the demo
// isn't overwritten by real data) and never saves the fake ranks.
const previewMode = new URLSearchParams(location.search).has("preview-fx");

// The made-up standings, for history.js's live chart point (see
// fetchLiveEntry) to use instead of real data while previewing.
let previewStandingsOverride = null;

function buildPreviewStandings(realStandings, season) {
  const teams = getTeamsForSeason(season);
  const playersOf = (name) => (teams.find((t) => t.name === name)?.players || []).map(playerName);
  // [player, goals, assists] credited to each team in this made-up update.
  const events = new Map();
  if (realStandings[1]) {
    const [a, b] = playersOf(realStandings[1].name);
    events.set(realStandings[1].name, [[a, 1, 0], [b, 0, 1]].filter(([n]) => n));
  }
  if (realStandings[2]) {
    const [a] = playersOf(realStandings[2].name);
    events.set(realStandings[2].name, [[a, 0, 1]].filter(([n]) => n));
  }

  const fake = realStandings.map((team) => {
    const breakdown = (team.playerBreakdown || []).map((p) => ({ ...p }));
    let score = team.score;
    (events.get(team.name) || []).forEach(([name, goals, assists]) => {
      // describeScoreChange diffs against the previous render's stats —
      // make sure these players have a baseline there to diff against.
      const key = `${team.name}::${name}`;
      if (previousPlayerStats && !previousPlayerStats.has(key)) previousPlayerStats.set(key, { goals: 0, assists: 0 });
      const prev = previousPlayerStats ? previousPlayerStats.get(key) : { goals: 0, assists: 0 };
      let entry = breakdown.find((p) => p.name === name);
      if (!entry) {
        entry = { name, goals: prev.goals, assists: prev.assists, points: prev.goals + prev.assists };
        breakdown.push(entry);
      }
      entry.goals += goals;
      entry.assists += assists;
      entry.points += goals + assists;
      score += goals + assists;
    });
    return { ...team, score, playerBreakdown: breakdown };
  });

  // Same sort + competition ranking as computeStandings.
  fake.sort((a, b) => b.score - a.score);
  fake.forEach((team, i) => {
    team.rank = i > 0 && team.score === fake[i - 1].score ? fake[i - 1].rank : i + 1;
  });
  return fake;
}

function runPreview(realStandings, season) {
  const fake = buildPreviewStandings(realStandings, season);
  previewStandingsOverride = fake.map((t) => ({ team: t.name, score: t.score }));
  renderStandings(fake, season);
  if (typeof renderChart === "function") renderChart(season);
  if (typeof showPreviewRecap === "function") showPreviewRecap(season, realStandings, fake);
}

function renderStandings(standings, season) {
  const topScore = standings.length ? standings[0].score : 0;
  // Only animate on a background poll update, not a fresh page/season
  // load — previousScores is null exactly when this is the latter (see
  // loadAndRender), same signal the score-flash effect keys off of.
  const oldPositions = previousScores ? captureRowPositions() : null;
  const freshLoad = !previousScores;

  // Crown + medal shine for every team in first — including ties — once
  // the leaders have actually scored (not for everyone sitting at 0
  // before the season starts).
  const leadersHaveScored = standings.length > 0 && standings[0].score > 0;

  // Every team has a `tonight` number or none does (see computeStandings).
  const showTonight = standings.some((t) => t.tonight != null);
  // Waiting on tonight's numbers: the column is there already, with dots.
  const loadingTonight = tonightLoading && !showTonight;
  // Missing only if a browser pairs a cached older index.html with this
  // script right after a deploy — then there's just no column.
  const hasTonight = (showTonight || loadingTonight) && Boolean(tonightHeader);
  // How the column arrives: growing in if it wasn't there a moment ago on a
  // table already on screen (a poll, or a first visit that couldn't tell it
  // was coming); values fading in where there were dots.
  const columnGrows = hasTonight && !table.hidden && !table.classList.contains("has-tonight");
  const valuesFadeIn = hasTonight && !loadingTonight && lastRenderLoadingTonight;
  if (tonightHeader) tonightHeader.hidden = !hasTonight;
  table.classList.toggle("has-tonight", hasTonight); // phone padding tweak in style.css
  table.classList.toggle("is-thinking", loadingTonight);
  if (columnGrows || valuesFadeIn) {
    const cls = columnGrows ? "tonight-grow" : "tonight-fill";
    table.classList.add(cls);
    setTimeout(() => table.classList.remove(cls), 700);
  }
  // Tonight's totals just became available: a fresh load, the dots giving way
  // to numbers, or the column appearing.
  if (showTonight && !previewMode && (freshLoad || columnGrows || valuesFadeIn)) {
    setTimeout(() => playTonightMoods(standings), TONIGHT_MOOD_DELAY_MS);
  }
  const columnCount = hasTonight ? 7 : 6;

  tbody.innerHTML = "";
  standings.forEach((team, i) => {
    const prevScore = previousScores ? previousScores.get(team.name) : undefined;
    const scoreIncreased = prevScore !== undefined && team.score > prevScore;
    const change = scoreIncreased ? describeScoreChange(team) : null;
    const isLeader = leadersHaveScored && team.rank === 1;
    // Blank for every team tied at rank 1 too, not just the literal first
    // row — nobody's "ahead" of them, ties included.
    const behindNext = team.rank === 1 ? "" : (standings[i - 1].score - team.score).toLocaleString();
    const behind1st = team.rank === 1 ? "" : (topScore - team.score).toLocaleString();
    const warningParts = [];
    if (team.missing.length) warningParts.push(`no data found for: ${team.missing.join(", ")}`);
    if (team.ambiguous.length) {
      warningParts.push(`multiple players named ${team.ambiguous.join(", ")} — add team/position in teams.js to disambiguate`);
    }
    if (team.cost > COST_WARNING_THRESHOLD) {
      warningParts.push(`total cost is ${team.cost.toLocaleString()}, over the ${COST_WARNING_THRESHOLD.toLocaleString()} limit`);
    }
    if (team.activeCount !== EXPECTED_ROSTER_SIZE) {
      warningParts.push(`roster has ${team.activeCount} current players, not ${EXPECTED_ROSTER_SIZE} (traded-away players don't count)`);
    }
    const warning = warningParts.length
      ? ` <span class="warn" title="${warningParts.join("; ")}">⚠</span>`
      : "";
    const teamHref = `team.html?name=${encodeURIComponent(team.name)}&season=${encodeURIComponent(season)}`;
    const logoSrc = getTeamLogo(season, team.name);
    // Wrapped so a rank-change mood (see playMoods) can position its
    // sparkle/tear effect relative to the logo.
    const crown = isLeader ? `<span class="leader-crown" title="Leader" aria-label="Leader">👑</span>` : "";
    const logo = logoSrc
      ? `<span class="team-logo-wrap">${crown}<img class="team-logo" src="${logoSrc}" alt="" width="28" height="28"></span>`
      : "";
    // Goal lamp (red) if any goal was scored since the last poll, a softer
    // blue if it was only assists — both replace the plain green flash.
    const lightClass = change && change.goals ? "goal-light" : change && change.assists ? "assist-light" : "";

    const tr = document.createElement("tr");
    tr.dataset.team = team.name;
    if (scoreIncreased) tr.classList.add("score-flash");
    if (lightClass) tr.classList.add(lightClass);
    tr.innerHTML = `
      <td class="num">${rankCell(team.rank, isLeader)}</td>
      <td class="team-logo-col">${logo}</td>
      <td class="team-name"><a href="${teamHref}">${team.name}</a>${warning}</td>
      <td class="num score"><span class="score-num">${(scoreIncreased ? prevScore : team.score).toLocaleString()}</span></td>
      ${!hasTonight ? "" : loadingTonight
        ? `<td class="num tonight is-loading" aria-label="Tonight's points are loading"><span class="tonight-dots" aria-hidden="true"><i></i><i></i><i></i></span></td>`
        : `<td class="num tonight${team.tonight > 0 ? " scored" : ""}"><span class="tonight-val">+${team.tonight.toLocaleString()}</span></td>`}
      <td class="num">${behindNext}</td>
      <td class="num">${behind1st}</td>
    `;
    tbody.appendChild(tr);
    // Count up from the previous score rather than jumping straight there.
    if (scoreIncreased) animateScoreCount(tr.querySelector(".score-num"), prevScore, team.score);

    // A separate full-width row rather than cramming this into the narrow
    // team-name cell — there's room for more than one contributor's name
    // here. Shares the same score-flash animation/timing as the row above
    // so the two read as one highlight, and is removed once that
    // animation ends rather than sticking around until the next poll.
    if (change) {
      const eventRow = document.createElement("tr");
      eventRow.className = `score-flash score-event-row ${lightClass}`;
      eventRow.innerHTML = `<td colspan="${columnCount}"><div class="score-event">${change.text}</div></td>`;
      tbody.appendChild(eventRow);
      setTimeout(() => eventRow.remove(), SCORE_FLASH_MS);
    }
  });
  previousScores = new Map(standings.map((t) => [t.name, t.score]));
  previousPlayerStats = new Map();
  standings.forEach((team) => {
    (team.playerBreakdown || []).forEach((p) => {
      previousPlayerStats.set(`${team.name}::${p.name}`, { goals: p.goals, assists: p.assists });
    });
  });
  if (oldPositions) animateRowReorder(oldPositions);
  applyLinkedRow();

  // Live rank changes since the last poll. A fresh load has no previous
  // ranks — loadAndRender compares it against this browser's cached ranks
  // instead. Saved every render so a reload doesn't replay the same moods.
  const currentRanks = new Map(standings.map((t) => [t.name, t.rank]));
  if (previousRanks) playMoods(rankMoods(previousRanks, currentRanks));
  // The crown's flight waits for the table to settle: a poll's rows slide
  // for 400ms; a fresh load gets the same short beat the moods do.
  const playCrown = prepareCrownHandoff(previousRanks || pendingRankBaseline, currentRanks);
  pendingRankBaseline = null;
  if (playCrown) setTimeout(playCrown, previousRanks ? 450 : 400);
  previousRanks = currentRanks;
  saveCachedRanks(season, currentRanks);

  statusEl.hidden = true;
  table.hidden = false;
  table.classList.remove("is-stale"); // see paintInstant
  lastRenderLoadingTonight = loadingTonight;
  if (!loadingTonight && !previewMode) rememberTonightShown(showTonight ? currentNightDate() : null);
}

function buildSeasonOptions() {
  const seasons = getPoolSeasons();
  seasonSelect.innerHTML = seasons
    .map((s) => `<option value="${s}">${formatSeasonLabel(s)}</option>`)
    .join("");

  const requestedSeason = new URLSearchParams(location.search).get("season");
  seasonSelect.value = seasons.includes(requestedSeason) ? requestedSeason : seasons[seasons.length - 1];
  // Nothing to choose between until a second season exists.
  document.getElementById("season-controls").hidden = seasons.length <= 1;
  return seasonSelect.value;
}

// Polling interval is just how often the UI checks in — the actual
// network cost is capped by fetchAllPlayersForSeason's own 5-minute
// cache regardless of how often this fires, so it's cheap to poll often.
const POLL_INTERVAL_MS = 60 * 1000;
let currentSeason = null;

// ---- Instant paint -----------------------------------------------------------
// The standings need a few requests (live points, season totals), so a fresh
// load puts something on screen straight away: the last standings this
// browser rendered, or on a first visit the newest daily snapshot — shown
// dimmed (.is-stale) until the real numbers land. Only the numbers matter
// for that, so what's kept is just each team's computed standings.
const LAST_STANDINGS_KEY_PREFIX = "nhl-points-last-standings:v2:"; // v2: see RANKS_CACHE_KEY_PREFIX

function saveLastStandings(season, standings) {
  if (previewMode) return; // never keep ?preview-fx's made-up numbers
  try {
    // "Tonight" is only true of the moment it was computed.
    localStorage.setItem(LAST_STANDINGS_KEY_PREFIX + season, JSON.stringify(standings.map((t) => ({ ...t, tonight: null }))));
  } catch {
    // ignore (storage full/disabled)
  }
}

function loadLastStandings(season) {
  try {
    const standings = JSON.parse(localStorage.getItem(LAST_STANDINGS_KEY_PREFIX + season) || "null");
    return Array.isArray(standings) && standings.length ? standings : null;
  } catch {
    return null;
  }
}

// The newest daily snapshot dressed up as standings: scores and ranks, and
// nothing that would trigger a warning (those wait for the real numbers).
async function snapshotStandings(season) {
  const history = await fetchSnapshotHistory();
  const latest = (history[season] || []).slice().sort((a, b) => a.date.localeCompare(b.date)).pop();
  if (!latest) return null;
  const sorted = latest.standings.slice().sort((a, b) => b.score - a.score);
  const standings = sorted.map((s) => ({
    name: s.team, score: s.score, tonight: null, missing: [], ambiguous: [],
    cost: 0, activeCount: EXPECTED_ROSTER_SIZE, playerBreakdown: [],
  }));
  standings.forEach((team, i) => {
    team.rank = i > 0 && team.score === standings[i - 1].score ? standings[i - 1].rank : i + 1;
  });
  return standings;
}

// Paints the stand-in table; false if there was nothing to show or the real
// numbers got there first (`isStale` says so).
async function paintInstant(season, isStale) {
  let standings = loadLastStandings(season);
  if (!standings) {
    try {
      standings = await snapshotStandings(season);
    } catch {
      return false;
    }
  }
  if (!standings || isStale()) return false;

  // Rendering saves the ranks it shows, which would replace the ones from
  // the last real visit that the rank moods compare against.
  const savedRanks = loadCachedRanks(season);
  tonightLoading = expectingTonight();
  renderStandings(standings, season);
  if (savedRanks) saveCachedRanks(season, savedRanks);
  table.classList.add("is-stale");
  // The real numbers should arrive as a plain first load: nothing flashes
  // or slides just because they differ from the stand-in.
  previousScores = null;
  previousPlayerStats = null;
  previousRanks = null;
  markTiming("standings:instant");
  return true;
}

// ---- Suspicious updates --------------------------------------------------------
// A team's total falling by more than SCORE_DROP_LIMIT (common.js) means the
// NHL's data came back wrong, so the update is held back: the table keeps the
// last good numbers and a warning says why. The next poll tries again, and
// "Show them anyway" accepts the new numbers if they turn out to be right
// (a correction, a trade fixed in teams.js).
const warningEl = document.getElementById("standings-warning");
const lastGoodScores = new Map(); // season -> Map(team -> score), this page view
let acceptDrops = false;

// What the new numbers are checked against: the last good ones, from this page
// view or the last visit — or on a first visit the latest daily snapshot.
async function trustedScores(season) {
  if (lastGoodScores.has(season)) return lastGoodScores.get(season);
  const saved = loadLastStandings(season);
  if (saved) return scoresByTeam(saved);
  try {
    const snapshot = await snapshotStandings(season);
    return snapshot ? scoresByTeam(snapshot) : null;
  } catch {
    return null;
  }
}

function showDropWarning(drops) {
  console.warn("Standings update held back — scores dropped:", drops);
  const worst = drops[0];
  const which = drops.length > 1 ? `${drops.length} teams' totals` : `${worst.team}'s total`;
  warningEl.textContent =
    `⚠️ The latest NHL numbers look wrong — ${which} would fall (${worst.team}: ${worst.before} → ${worst.after}) — ` +
    "so the standings weren't updated. Showing the last good ones. ";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "link-button";
  button.textContent = "Show them anyway";
  button.addEventListener("click", () => {
    acceptDrops = true;
    loadAndRender(false);
  });
  warningEl.append(button);
  warningEl.hidden = false;
}

async function loadAndRender(isInitialLoad) {
  // ?preview-fx: after the first render, the table shows made-up data —
  // don't let a background poll overwrite it with real data.
  if (previewMode && !isInitialLoad) return;
  if (isInitialLoad) {
    statusEl.hidden = false;
    statusEl.textContent = "Loading standings…";
    statusEl.classList.add("loading-pulse");
    previousScores = null; // a fresh load or season switch shouldn't flash anything
    previousPlayerStats = null;
    previousRanks = null;
    warningEl.hidden = true;
  }

  let freshDone = false;
  let painted = false;
  try {
    const rosters = Promise.all([
      fetchAllPlayersForSeason(currentSeason),
      // Only used for the cost warning — a failure here shouldn't block
      // the standings themselves from rendering.
      fetchAllPlayersForSeason(previousSeasonId(currentSeason)).catch(() => []),
    ]);
    // Asked for now, not when "Tonight" needs it, so it's no extra wait.
    if (!previewMode) latestSnapshotDate(currentSeason);
    if (isInitialLoad && !previewMode) {
      paintInstant(currentSeason, () => freshDone).then((done) => { painted = done; });
    }
    const [roster, previousRoster] = await rosters;
    // ?preview-fx's made-up update has no per-night data to show.
    const tonightDate = previewMode ? null : await tonightDateFor(currentSeason, roster);
    const standings = computeStandings(currentSeason, getTeamsForSeason(currentSeason), roster, previousRoster, tonightDate);
    const drops = previewMode || acceptDrops ? [] : findScoreDrops(await trustedScores(currentSeason), scoresByTeam(standings));
    acceptDrops = false;
    if (drops.length) {
      // Whatever is on screen (the last good numbers) stays.
      stopTonightLoading();
      showDropWarning(drops);
      return;
    }
    warningEl.hidden = true;
    lastGoodScores.set(currentSeason, scoresByTeam(standings));
    freshDone = true;
    tonightLoading = false;
    markTiming("standings:computed");
    // Read before rendering — renderStandings overwrites the cache.
    // ?preview-crown pretends the last visit had the runner-up in front, to
    // see the crown hand-off (and the moods that go with it) on demand.
    const crownDemo = isInitialLoad && !previewMode && new URLSearchParams(location.search).has("preview-crown");
    const cachedRanks = crownDemo
      ? swapLeaderRanks(standings)
      : isInitialLoad ? loadCachedRanks(currentSeason) : null;
    pendingRankBaseline = previewMode ? null : cachedRanks;
    renderStandings(standings, currentSeason);
    saveLastStandings(currentSeason, standings);
    markTiming("standings:rendered");

    if (isInitialLoad) {
      if (previewMode) {
        setTimeout(() => runPreview(standings, currentSeason), 900);
      } else if (new URLSearchParams(location.search).has("preview-moods")) {
        setTimeout(() => playMoods(previewMoods(standings)), 400);
      } else {
        // Only what moved since this browser's last visit (nothing on a
        // first visit). Short delay so the table has visibly settled first.
        const currentRanks = new Map(standings.map((t) => [t.name, t.rank]));
        setTimeout(() => playMoods(rankMoods(cachedRanks, currentRanks)), 400);
      }
    }
  } catch (err) {
    // A background poll failing shouldn't disrupt an already-rendered
    // page — only surface the error if this was the initial load.
    if (isInitialLoad) {
      stopTonightLoading();
      statusEl.hidden = false;
      statusEl.classList.remove("loading-pulse");
      statusEl.textContent = painted
        ? "Couldn't update the standings — showing the last ones saved in this browser."
        : `Error loading standings: ${err.message}`;
    }
  }
}

function startPolling() {
  setInterval(() => {
    if (document.visibilityState === "visible") loadAndRender(false);
  }, POLL_INTERVAL_MS);

  // Catch up immediately when the tab regains focus, rather than
  // waiting for the next tick.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") loadAndRender(false);
  });
}

async function init() {
  currentSeason = buildSeasonOptions();
  await loadAndRender(true);
  startPolling();

  seasonSelect.addEventListener("change", () => {
    currentSeason = seasonSelect.value;
    loadAndRender(true);
  });
}

init();
