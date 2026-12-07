/**
 * Vercel Serverless Function: get-greyhound-form
 *
 * For each race checks:
 *  - Trap 1: did it win its last real race? (any venue)         → trap1Won
 *  - Trap 1: did it win its last real race at same C&D?         → isCDWinner
 *  - Trap 2: last-race SP & whether it dropped in grade         → trap2LastOdds, trap2GradeDrop
 *  - Recommended rule (Sept-Nov 2026 UK validated):
 *      isCDWinner && !trap2GradeDrop (plus Trap 2 live odds >= 4.0 today) → recommended
 *  - Legacy core rule:
 *      trap1Won && trap2LastOdds > 4.0                          → qualifies
 */

const formCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

// Canonical venue aliases (all normalized lowercase alphanumeric)
const VENUE_GROUPS = [
  ["sheffield", "owlerton"],
  ["starpelaw", "pelawgrange", "pelaw"],
  ["dunstallpark", "wolverhampton"],
  ["valley", "ystradmynach"],
  ["hove", "brightonhove"],
  ["monmore", "monmoregreen"],
  ["shelbourne", "shelbournepark"],
  ["harolds", "haroldscross"],
];

// Normalise track names for robust venue matching
const normalizeTrack = (track) => {
  if (!track) return "";
  return track
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/\s+(stadium|track|park|downs|greyhound|green)$/g, "")
    .replace(/\s*\(.*?\)\s*/g, "") // remove parenthetical e.g. "(Owlerton)"
    .replace(/[^a-z0-9]/g, "");
};

// Check if two venue names refer to the same track
const venuesMatch = (gbgbTrack, betfairVenue) => {
  const a = normalizeTrack(gbgbTrack);
  const b = normalizeTrack(betfairVenue);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;

  for (const group of VENUE_GROUPS) {
    const hasA = group.some((alias) => a === alias || a.includes(alias) || alias.includes(a));
    const hasB = group.some((alias) => b === alias || b.includes(alias) || alias.includes(b));
    if (hasA && hasB) return true;
  }
  return false;
};

// Convert fractional SP string (e.g. "5/1", "2/1F", "5/2JF", "11/4") to decimal odds
const parseSP = (sp) => {
  if (sp === null || sp === undefined) return null;
  if (typeof sp === "number") return isNaN(sp) ? null : sp;
  const str = String(sp).replace(/[A-Za-z]/g, "").trim();
  if (!str) return null;
  if (str.includes("/")) {
    const [num, den] = str.split("/").map(Number);
    if (!isNaN(num) && !isNaN(den) && den !== 0) return num / den + 1;
  }
  const n = parseFloat(str);
  return isNaN(n) ? null : n;
};

// Check whether a GBGB entry is a trial rather than a competitive race
const isTrialRace = (race) => {
  const rType = String(race.raceType || "").trim().toLowerCase();
  if (rType === "trial") return true;
  const rClass = String(race.raceClass || "").trim();
  if (/^T\d*$/i.test(rClass)) return true;
  if (race.resultPosition === null || race.resultPosition === undefined || race.resultPosition <= 0) {
    return true;
  }
  return false;
};

// Parse grade into { letter, num }, e.g. "A10" -> { letter: "A", num: 10 }
const parseGrade = (gradeStr) => {
  if (!gradeStr) return null;
  const m = String(gradeStr).trim().match(/^([A-Za-z]+)(\d+)$/);
  if (!m) return null;
  return { letter: m[1].toUpperCase(), num: parseInt(m[2], 10) };
};

/**
 * Fetch the most recent completed REAL race (skipping trials) for a named dog from GBGB.
 */
const fetchDogLastRace = async (dogName) => {
  const cleanName = dogName.replace(/^[1-8]\.\s*/, "").trim();
  if (!cleanName) return null;

  const cacheKey = cleanName.toLowerCase();
  const cached = formCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    // Step 1: Autocomplete lookup to get official dogId
    const autoUrl = `https://api.gbgb.org.uk/api/dogs/autocomplete/${encodeURIComponent(cleanName)}`;
    const autoRes = await fetch(autoUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (BetBot/1.0)" },
    });
    if (!autoRes.ok) return null;

    const autoData = await autoRes.json();
    if (!Array.isArray(autoData) || autoData.length === 0) return null;

    const match =
      autoData.find((d) => d.dogName.toLowerCase() === cleanName.toLowerCase()) ||
      autoData[0];

    if (!match?.dogId) return null;

    // Step 2: Fetch recent race history (ask for 15 so we skip past any trials)
    const histUrl = `https://api.gbgb.org.uk/api/results/dog/${match.dogId}?page=1&itemsPerPage=15`;
    const histRes = await fetch(histUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (BetBot/1.0)" },
    });
    if (!histRes.ok) return null;

    const histData = await histRes.json();
    const items = histData.items || [];

    // Find most recent completed competitive race (not a trial)
    const completed = items.filter((r) => !isTrialRace(r));
    if (completed.length === 0) return null;

    const last = completed[0];
    const result = {
      dogName: match.dogName,
      dogId: match.dogId,
      resultPosition: last.resultPosition,
      trackName: last.trackName,
      raceDistance: last.raceDistance,
      raceDate: last.raceDate,
      trapNumber: last.trapNumber,
      raceClass: last.raceClass ?? null,
      bsp: parseSP(last.SP ?? last.bsp ?? null),
    };

    formCache.set(cacheKey, { data: result, timestamp: now });
    return result;
  } catch (err) {
    console.error(`[get-greyhound-form] Error for "${cleanName}":`, err.message);
    return null;
  }
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const races = req.body?.races || [];
    if (!Array.isArray(races) || races.length === 0) {
      const { dogName, venue, distance } = req.query;
      if (dogName) {
        const lastRace = await fetchDogLastRace(dogName);
        if (!lastRace) return res.status(200).json({ isCDWinner: false, lastRace: null });
        const venueMatch = venuesMatch(lastRace.trackName, venue);
        const distMatch = parseInt(lastRace.raceDistance, 10) === parseInt(distance, 10);
        const won = lastRace.resultPosition === 1;
        return res.status(200).json({
          isCDWinner: won && venueMatch && distMatch,
          trap1Won: won,
          venueMatch,
          distMatch,
          lastRace,
        });
      }
      return res.status(400).json({ error: "No races provided in body or query" });
    }

    // Process in chunks of 6 (frontend already chunks races to ~12 per request)
    const results = {};
    const chunkSize = 6;

    for (let i = 0; i < races.length; i += chunkSize) {
      const chunk = races.slice(i, i + chunkSize);
      await Promise.all(
        chunk.map(async (race) => {
          try {
            const { id, trap1Dog, trap2Dog, venue, distance, raceClass } = race;

            // Fetch Trap 1 and Trap 2 in parallel
            const [t1, t2] = await Promise.all([
              trap1Dog ? fetchDogLastRace(trap1Dog) : Promise.resolve(null),
              trap2Dog ? fetchDogLastRace(trap2Dog) : Promise.resolve(null),
            ]);

            // ── Trap 1 form ────────────────────────────────────────────
            let trap1Won = false;
            let isCDWinner = false;
            let trap1LastRace = null;

            if (t1) {
              const venueMatch = venuesMatch(t1.trackName, venue);
              const distMatch = parseInt(t1.raceDistance, 10) === parseInt(distance, 10);
              trap1Won = t1.resultPosition === 1;
              isCDWinner = trap1Won && venueMatch && distMatch;
              trap1LastRace = {
                track: t1.trackName,
                dist: t1.raceDistance,
                pos: t1.resultPosition,
                date: t1.raceDate,
                raceClass: t1.raceClass,
                venueMatch,
                distMatch,
              };
            }

            // ── Trap 2 last-race odds & grade comparison ───────────────
            let trap2LastOdds = null;
            let trap2LastRace = null;
            let trap2GradeDrop = false;
            let trap2GradeStatus = null; // "drop" | "same" | "up" | null

            if (t2) {
              trap2LastOdds = t2.bsp;
              const todayParsed = parseGrade(raceClass);
              const lastParsed = parseGrade(t2.raceClass);

              if (todayParsed && lastParsed && todayParsed.letter === lastParsed.letter) {
                if (todayParsed.num > lastParsed.num) {
                  trap2GradeDrop = true;
                  trap2GradeStatus = "drop";
                } else if (todayParsed.num === lastParsed.num) {
                  trap2GradeStatus = "same";
                } else {
                  trap2GradeStatus = "up";
                }
              }

              trap2LastRace = {
                track: t2.trackName,
                dist: t2.raceDistance,
                pos: t2.resultPosition,
                date: t2.raceDate,
                bsp: t2.bsp,
                raceClass: t2.raceClass,
                todayClass: raceClass || null,
              };
            }

            // ── Strategy flags ─────────────────────────────────────────
            // Recommended #1 (Sept-Nov 2026): T1 C&D Winner + T2 NOT dropping in grade (+ live odds >= 4.0)
            const recommended = isCDWinner && !trap2GradeDrop;
            // Legacy core rule: T1 Won Last + T2 prev odds > 4.0
            const trap2OddsOk = trap2LastOdds !== null && trap2LastOdds > 4.0;
            const qualifies = trap1Won && trap2OddsOk;

            results[id] = {
              recommended,
              isCDWinner,
              trap1Won,
              qualifies,
              trap2LastOdds,
              trap2OddsOk,
              trap2GradeDrop,
              trap2GradeStatus,
              lastRace: trap1LastRace,
              trap2LastRace,
            };
          } catch (raceErr) {
            console.error(`[get-greyhound-form] Error processing race ${race?.id}:`, raceErr.message);
          }
        })
      );
    }

    return res.status(200).json(results);
  } catch (error) {
    console.error("[get-greyhound-form] Handler error:", error);
    return res.status(500).json({ error: error.message });
  }
}
