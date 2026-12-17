// Loads the real, live Standings page with a headless browser and runs the
// site's own scoring in it — rather than reimplementing the scoring rules
// (trades, injuries, name disambiguation) a second time in Node. That logic
// already lives in teams.js/standings.js; this just runs it once a day and
// records the result.
//
// GitHub starts the scheduled run at an unpredictable time — sometimes in the
// middle of the evening's games — so a snapshot is not "what the page shows
// now". It's the standings through the last night that's over (the site's own
// lastNightDate, in common.js), with anything a game still under way has added
// taken back out (rosterThrough), and it's tagged with that night.
import { chromium } from "playwright";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";

const SITE_URL = "https://curttree.github.io/hockeypool/";
const AWARDS_PAGE_URL = `${SITE_URL}awards.html`;
const DATA_PATH = "../../data/standings-history.json";
// Every skater's season point total as of each snapshot, keyed by NHL
// playerId (stable across name changes). The team page's "Last Night"
// column is the latest snapshot minus the one before it, so only the
// two most recent are kept per season to keep the file small.
const PLAYER_POINTS_PATH = "../../data/player-points.json";
const PLAYER_POINTS_KEEP = 2;
// The weekly awards (see awards.js): one entry per finished week, handed out
// by the Sunday-morning run, which closes the week ending the day before.
const AWARDS_PATH = "../../data/weekly-awards.json";
// Each day's injury report, for the pool's players only (nothing else
// records past reports), keyed by player name as written in teams.js. Only
// the last couple of weeks are kept — the weekly awards, which are what
// use it, are saved separately once worked out.
const INJURIES_PATH = "../../data/injury-history.json";
const INJURIES_KEEP = 14;

async function captureSnapshot() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(SITE_URL, { waitUntil: "networkidle" });
    await page.waitForSelector("#standings-table:not([hidden])", { timeout: 45000 });

    const season = await page.$eval("#season", (el) => el.value);

    // The night this snapshot is for: the last one that's over. A run at 8pm
    // is for the night before, not the one whose games are on.
    const snapshotDate = await page.evaluate(() => lastNightDate());

    // Each team's score and every skater's points through that night, from the
    // page's own roster fetch (common.js) and scoring (standings.js). Players
    // with 0 points are left out — a missing id just means 0.
    const { standings, playerPoints } = await page.evaluate(async ({ s, night }) => {
      const [roster, previousRoster] = await Promise.all([
        fetchAllPlayersForSeason(s),
        fetchAllPlayersForSeason(previousSeasonId(s)).catch(() => []),
      ]);
      const through = rosterThrough(roster, night);
      return {
        standings: computeStandings(s, getTeamsForSeason(s), through, previousRoster).map((t) => ({ team: t.name, score: t.score })),
        playerPoints: Object.fromEntries(through.filter((p) => p.points > 0).map((p) => [p.playerId, p.points])),
      };
    }, { s: season, night: snapshotDate });

    // Today's injury report, narrowed to the pool's players. ESPN being down
    // gives an empty report — treated as "no report", not "nobody's hurt".
    let injuries = null;
    try {
      injuries = await page.evaluate(async (s) => {
        const report = await fetchInjuries();
        if (!report.size) return null;
        const hurt = {};
        getTeamsForSeason(s).forEach((team) => team.players.forEach((entry) => {
          const name = playerName(entry);
          const hit = report.get(normalizePlayerName(name));
          if (hit) hurt[name] = { status: hit.status, type: hit.type, returnDate: hit.returnDate };
        }));
        return hurt;
      }, season);
    } catch (err) {
      console.warn(`Couldn't read the injury report: ${err.message}`);
    }

    // On the Sunday-morning run (a Saturday snapshot) the week is over: work
    // out its awards in the Awards page (which has awards.js), with the
    // rosters, trades and injury report to hand. Best-effort — the snapshot
    // matters more.
    let weekAwards = null;
    if (new Date(`${snapshotDate}T12:00:00Z`).getUTCDay() === 6) {
      try {
        const seasonHistory = loadJson(DATA_PATH)[season] || [];
        const weekStart = new Date(Date.parse(snapshotDate) - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const before = seasonHistory.filter((e) => e.date < weekStart).pop();
        await page.goto(AWARDS_PAGE_URL, { waitUntil: "networkidle" });
        weekAwards = await page.evaluate(
          async (args) => (typeof buildWeeklyAwards === "function"
            ? buildWeeklyAwards(args.season, args.weekEnd, args.previous, args.current, {
              // The report just saved, if there is one, else a fresh read.
              injuries: args.injuries ? new Map(Object.keys(args.injuries).map((name) => [normalizePlayerName(name), {}])) : true,
              firstDate: args.firstDate,
            })
            : null),
          {
            season,
            weekEnd: snapshotDate,
            previous: before ? before.standings : null,
            current: standings,
            injuries,
            firstDate: seasonHistory.length ? seasonHistory[0].date : snapshotDate,
          }
        );
      } catch (err) {
        console.warn(`Couldn't work out the weekly awards: ${err.message}`);
      }
    }

    return { season, snapshotDate, standings, playerPoints, injuries, weekAwards };
  } finally {
    await browser.close();
  }
}

function loadJson(path) {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8"));
}

function saveJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

// Adds the entry for entry.date to a date-sorted array, replacing any
// existing one — re-running the same day (e.g. manual dispatch)
// overwrites, doesn't duplicate.
function upsertByDate(entries, entry) {
  const existingIndex = entries.findIndex((e) => e.date === entry.date);
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  entries.sort((a, b) => a.date.localeCompare(b.date));
}

const { season, snapshotDate, standings, playerPoints, injuries, weekAwards } = await captureSnapshot();
if (!standings.length) {
  throw new Error("Scraped zero teams from the standings table — page likely didn't render as expected.");
}

const history = loadJson(DATA_PATH);
if (!history[season]) history[season] = [];

// A team falling well below the previous snapshot is bad data from the NHL,
// not hockey (scores only go up, bar the odd re-scored point) — save nothing
// and fail the run, so GitHub flags it and the last good snapshot stays. Set
// ALLOW_SCORE_DROP=1 (the workflow's "allow_score_drop" input) once a drop
// has been checked and is real.
// (In December 2026 the NHL's stats API started refusing the Worker's queries,
// the site added the live nights to an empty roster, and every team came out
// near 0 — better no snapshot than a wrong one in the history, the Last Night
// column and the awards.)
const SCORE_DROP_LIMIT = 10;
const previous = history[season].filter((e) => e.date < snapshotDate).pop();
if (previous && !process.env.ALLOW_SCORE_DROP) {
  const was = new Map(previous.standings.map((t) => [t.team, t.score]));
  const drops = standings
    .filter((t) => was.has(t.team) && was.get(t.team) - t.score > SCORE_DROP_LIMIT)
    .map((t) => `${t.team}: ${was.get(t.team)} (${previous.date}) -> ${t.score} (${snapshotDate})`);
  if (drops.length) {
    throw new Error(
      `Not saving the ${snapshotDate} snapshot: ${drops.length} team(s) fell by more than ${SCORE_DROP_LIMIT} points, ` +
      `which points to bad data from the NHL.\n  ${drops.join("\n  ")}\n` +
      "If the drop is real, re-run the workflow with allow_score_drop ticked."
    );
  }
}

upsertByDate(history[season], { date: snapshotDate, standings });
saveJson(DATA_PATH, history);

const pointsHistory = loadJson(PLAYER_POINTS_PATH);
if (!pointsHistory[season]) pointsHistory[season] = [];
upsertByDate(pointsHistory[season], { date: snapshotDate, points: playerPoints });
pointsHistory[season] = pointsHistory[season].slice(-PLAYER_POINTS_KEEP);
saveJson(PLAYER_POINTS_PATH, pointsHistory);

if (injuries) {
  const injuryHistory = loadJson(INJURIES_PATH);
  if (!injuryHistory[season]) injuryHistory[season] = [];
  upsertByDate(injuryHistory[season], { date: snapshotDate, injuries });
  injuryHistory[season] = injuryHistory[season].slice(-INJURIES_KEEP);
  saveJson(INJURIES_PATH, injuryHistory);
}

if (weekAwards) {
  const awardsHistory = loadJson(AWARDS_PATH);
  if (!awardsHistory[season]) awardsHistory[season] = [];
  const existing = awardsHistory[season].findIndex((w) => w.weekEnd === weekAwards.weekEnd);
  if (existing >= 0) awardsHistory[season][existing] = weekAwards; // a re-run replaces it
  else awardsHistory[season].push(weekAwards);
  awardsHistory[season].sort((a, b) => a.weekEnd.localeCompare(b.weekEnd));
  saveJson(AWARDS_PATH, awardsHistory);
  console.log(`Weekly awards for the week ending ${weekAwards.weekEnd}: ${Object.keys(weekAwards.awards).join(", ") || "none"}.`);
}

console.log(
  `Snapshotted ${standings.length} teams and ${Object.keys(playerPoints).length} scoring skaters ` +
  `for season ${season} on ${snapshotDate}.`
);
