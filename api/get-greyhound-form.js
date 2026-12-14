/**
 * Vercel Serverless Function: get-greyhound-form
 *
 * Primary source: Racing Post Greyhound Bet (greyhoundbet.racingpost.com)
 *   - Uses the updated Next.js racecards index & /form pages (Dec 2026+)
 *   - Falls back to Greyhound Bet dog search (/dogs/search) and GBGB API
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

const RP_BASE = "https://greyhoundbet.racingpost.com";
const RP_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
};

const formCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

let rpIndexCache = { date: null, timestamp: 0, entries: [], bySlugTime: new Map() };
const RP_INDEX_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Canonical venue aliases (all normalized lowercase alphanumeric, including Racing Post abbreviations)
const VENUE_GROUPS = [
  ["sheffield", "sheff", "owlerton"],
  ["starpelaw", "pelawgrange", "pelaw"],
  ["dunstallpark", "dunpk", "wolverhampton"],
  ["valley", "ystradmynach"],
  ["hove", "brightonhove", "brightonandhove"],
  ["monmore", "monmr", "monmoregreen"],
  ["shelbourne", "shelb", "shelbournepark"],
  ["harolds", "hcross", "haroldscross"],
  ["centralpark", "cpark", "sittingbourne"],
  ["nottingham", "notts", "colwickpark"],
  ["romford", "romfd"],
  ["crayford", "crayf"],
  ["swindon", "swndn"],
  ["sunderland", "sund"],
  ["newcastle", "newc"],
  ["kinsley", "kins"],
  ["oxford", "oxfd"],
  ["perrybarr", "pbarr", "perry"],
  ["towcester", "towc"],
  ["yarmouth", "yarm"],
  ["doncaster", "donc"],
  ["suffolkdowns", "suffolk"],
  ["henlow", "henlw"],
];

const unescapeHtml = (str) => {
  if (!str) return "";
  return String(str)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
};

const normDogName = (name) =>
  unescapeHtml(String(name || ""))
    .replace(/^[1-8]\.\s*/, "")
    .replace(/\s*\(res\)\s*/i, "")
    .replace(/&/g, "and")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

// Normalise track names for robust venue matching
const normalizeTrack = (track) => {
  if (!track) return "";
  return unescapeHtml(track)
    .toLowerCase()
    .replace(/^the\s+/, "")
    .replace(/\s*\(.*?\)\s*/g, "") // remove parenthetical e.g. "(Owlerton)" or "(T)"
    .replace(/\s+(stadium|track|park|downs|greyhound|green)$/g, "")
    .replace(/[^a-z0-9]/g, "");
};

// Check if two venue names refer to the same track
const venuesMatch = (trackA, trackB) => {
  const a = normalizeTrack(trackA);
  const b = normalizeTrack(trackB);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;

  for (const group of VENUE_GROUPS) {
    const hasA = group.some((alias) => a === alias || a.includes(alias) || alias.includes(a));
    const hasB = group.some((alias) => b === alias || b.includes(alias) || alias.includes(b));
    if (hasA && hasB) return true;
  }
  return false;
};

// Convert fractional/text SP string (e.g. "5/1", "2/1F", "5/2JF", "Evs", "11/4") to decimal odds
const parseSP = (sp) => {
  if (sp === null || sp === undefined) return null;
  if (typeof sp === "number") return isNaN(sp) ? null : sp;
  const raw = String(sp).trim();
  if (!raw) return null;
  if (/^ev(?:s|ens)?(?:[jf]*)$/i.test(raw)) return 2.0;
  const str = raw.replace(/[A-Za-z]/g, "").trim();
  if (!str) return null;
  if (str.includes("/")) {
    const [num, den] = str.split("/").map(Number);
    if (!isNaN(num) && !isNaN(den) && den !== 0) return num / den + 1;
  }
  const n = parseFloat(str);
  return isNaN(n) ? null : n;
};

// Parse grade into { letter, num }, e.g. "A10" -> { letter: "A", num: 10 }
const parseGrade = (gradeStr) => {
  if (!gradeStr) return null;
  const m = String(gradeStr).trim().match(/^([A-Za-z]+)(\d+)$/);
  if (!m) return null;
  return { letter: m[1].toUpperCase(), num: parseInt(m[2], 10) };
};

const fetchWithTimeout = async (url, options = {}, timeoutMs = 7000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const getLondonDate = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

// Parse a Greyhound Bet <tbody>...</tbody> form table into the most recent real race (skipping trials & NRs)
const parseRPFormTbody = (tbodyHtml, dogName) => {
  const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
  let rm;
  while ((rm = rowRe.exec(tbodyHtml)) !== null) {
    const cells = [];
    const tdRe = /<td([^>]*)>([\s\S]*?)<\/td>/g;
    let tm;
    while ((tm = tdRe.exec(rm[1])) !== null) {
      const attrs = tm[1];
      const titleMatch = attrs.match(/title="([^"]+)"/);
      const text = unescapeHtml(tm[2].replace(/<[^>]+>/g, "")).trim();
      cells.push({
        text,
        title: titleMatch ? unescapeHtml(titleMatch[1]).trim() : null,
      });
    }
    // Columns: Date(0), Track(1), Dist(2), Trp(3), Split(4), Bends(5), Pos(6), By(7),
    //          1st/2nd(8), Remarks(9), WnTm(10), Gng(11), Wght(12), SP(13), Grade(14), CalTm(15)
    if (cells.length < 15) continue;

    const trackText = cells[1].text;
    const trackName = cells[1].title || trackText.replace(/\s*\(T\)\s*$/i, "").trim();
    const grade = cells[14].text;
    const posText = cells[6].text;

    const isTrial = /\(T\)\s*$/i.test(trackText) || /^T\d*$/i.test(grade);
    const isNonRunner = !posText || /^(?:NR|N\/R|Void|Scr|Res)$/i.test(posText);
    if (isTrial || isNonRunner) continue;

    const posMatch = posText.match(/^(\d+)/);
    const resultPosition = posMatch ? parseInt(posMatch[1], 10) : 0;
    const raceDistance = parseInt(cells[2].text, 10) || null;
    const trapNumber = parseInt(cells[3].text, 10) || null;

    return {
      dogName,
      resultPosition,
      posText,
      trackName,
      raceDistance,
      raceDate: cells[0].text,
      trapNumber,
      raceClass: grade || null,
      bsp: parseSP(cells[13].text),
      source: "rp",
    };
  }
  return null;
};

// Parse all runners' form tables from a Greyhound Bet /racecards/.../form HTML page
const parseRPRaceFormPage = (html) => {
  const dogs = new Map();
  const parts = html.split("Recent form for ");
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const nameMatch = part.match(/^(?:<!-- -->)?([^<\n"]+)/);
    if (!nameMatch) continue;
    const rawName = unescapeHtml(nameMatch[1]).trim();
    const tbodyStart = part.indexOf("<tbody");
    if (tbodyStart === -1) continue;
    const tbodyEnd = part.indexOf("</tbody>", tbodyStart);
    if (tbodyEnd === -1) continue;

    const key = normDogName(rawName);
    if (!key || dogs.has(key)) continue;

    const lastRace = parseRPFormTbody(part.slice(tbodyStart, tbodyEnd), rawName);
    dogs.set(key, lastRace);
  }
  return dogs;
};

// Load and cache today's Greyhound Bet racecards index: (venueSlug, time) -> raceUrl
const getRPIndex = async () => {
  const today = getLondonDate();
  const now = Date.now();
  if (
    rpIndexCache.date === today &&
    now - rpIndexCache.timestamp < RP_INDEX_TTL_MS &&
    rpIndexCache.entries.length > 0
  ) {
    return rpIndexCache;
  }

  try {
    const res = await fetchWithTimeout(`${RP_BASE}/racecards/${today}`, { headers: RP_HEADERS }, 6000);
    if (!res.ok) return rpIndexCache;

    const html = await res.text();
    const escapedDate = today.replace(/-/g, "\\-");
    const linkRe = new RegExp(
      `href="(/racecards/${escapedDate}/([a-z0-9-]+)/(\\d+))"[^>]*>([\\s\\S]*?)</a>`,
      "g"
    );
    const bySlugTime = new Map();
    const entries = [];
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const path = m[1];
      const slug = m[2];
      const text = m[4].replace(/<[^>]+>/g, " ").trim();
      if (/^\d{1,2}:\d{2}$/.test(text)) {
        const paddedTime = text.length === 4 ? `0${text}` : text;
        const key = `${slug}|${paddedTime}`;
        if (!bySlugTime.has(key)) {
          bySlugTime.set(key, path);
          entries.push({ slug, time: paddedTime, path });
        }
      }
    }

    if (entries.length > 0) {
      rpIndexCache = { date: today, timestamp: now, entries, bySlugTime };
    }
    return rpIndexCache;
  } catch (err) {
    console.warn("[get-greyhound-form] RP index fetch failed:", err.message);
    return rpIndexCache;
  }
};

const findRPRacePath = (index, venue, time) => {
  if (!index?.entries?.length || !venue || !time) return null;
  const cleanTime = String(time).trim();
  const paddedTime = cleanTime.length === 4 ? `0${cleanTime}` : cleanTime;
  const slug = String(venue)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const exact = index.bySlugTime.get(`${slug}|${paddedTime}`);
  if (exact) return exact;

  const fuzzy = index.entries.find(
    (e) => e.time === paddedTime && venuesMatch(e.slug.replace(/-/g, " "), venue)
  );
  return fuzzy?.path || null;
};

// Fetch a single dog's last race from Greyhound Bet dog search (fallback when racecard lookup misses)
const fetchRPDogLastRace = async (dogName) => {
  const cleanName = dogName.replace(/^[1-8]\.\s*/, "").trim();
  if (!cleanName) return null;

  const dogKey = normDogName(cleanName);
  const cacheKey = `rp:${dogKey}`;
  const cached = formCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const searchUrl = `${RP_BASE}/dogs/search?name=${encodeURIComponent(cleanName)}`;
    const searchRes = await fetchWithTimeout(searchUrl, { headers: RP_HEADERS }, 5000);
    if (!searchRes.ok) return null;

    const searchHtml = await searchRes.text();
    const dogMatches = [...searchHtml.matchAll(/href="(\/dogs\/(\d+)\/([a-z0-9-]+))"/gi)];
    if (dogMatches.length === 0) return null;

    const targetSlug = cleanName
      .toLowerCase()
      .replace(/&/g, "and")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const best =
      dogMatches.find((m) => m[3] === targetSlug) ||
      dogMatches.find((m) => normDogName(m[3]) === dogKey) ||
      dogMatches[0];

    const dogRes = await fetchWithTimeout(`${RP_BASE}${best[1]}`, { headers: RP_HEADERS }, 5000);
    if (!dogRes.ok) return null;

    const dogHtml = await dogRes.text();
    const ts = dogHtml.indexOf("<tbody");
    if (ts === -1) return null;
    const te = dogHtml.indexOf("</tbody>", ts);
    if (te === -1) return null;

    const result = parseRPFormTbody(dogHtml.slice(ts, te), cleanName);
    formCache.set(cacheKey, { data: result, timestamp: now });
    return result;
  } catch (err) {
    console.warn(`[get-greyhound-form] RP dog search error for "${cleanName}":`, err.message);
    return null;
  }
};

// Secondary fallback: GBGB API (with short timeout so capacity 503/504s never stall the endpoint)
const isGBGBTrialRace = (race) => {
  const rType = String(race.raceType || "").trim().toLowerCase();
  if (rType === "trial") return true;
  const rClass = String(race.raceClass || "").trim();
  if (/^T\d*$/i.test(rClass)) return true;
  if (race.resultPosition === null || race.resultPosition === undefined || race.resultPosition <= 0) {
    return true;
  }
  return false;
};

const fetchGBGBDogLastRace = async (dogName, timeoutMs = 2500) => {
  const cleanName = dogName.replace(/^[1-8]\.\s*/, "").trim();
  if (!cleanName) return null;

  const cacheKey = `gbgb:${normDogName(cleanName)}`;
  const cached = formCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const autoUrl = `https://api.gbgb.org.uk/api/dogs/autocomplete/${encodeURIComponent(cleanName)}`;
    const autoRes = await fetchWithTimeout(autoUrl, { headers: { "User-Agent": "Mozilla/5.0 (BetBot/1.0)" } }, timeoutMs);
    if (!autoRes.ok) return null;

    const autoData = await autoRes.json();
    if (!Array.isArray(autoData) || autoData.length === 0) return null;

    const match =
      autoData.find((d) => d.dogName.toLowerCase() === cleanName.toLowerCase()) || autoData[0];
    if (!match?.dogId) return null;

    const histUrl = `https://api.gbgb.org.uk/api/results/dog/${match.dogId}?page=1&itemsPerPage=15`;
    const histRes = await fetchWithTimeout(histUrl, { headers: { "User-Agent": "Mozilla/5.0 (BetBot/1.0)" } }, timeoutMs);
    if (!histRes.ok) return null;

    const histData = await histRes.json();
    const items = histData.items || [];
    const completed = items.filter((r) => !isGBGBTrialRace(r));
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
      source: "gbgb",
    };

    formCache.set(cacheKey, { data: result, timestamp: now });
    return result;
  } catch {
    return null;
  }
};

const fetchDogLastRace = async (dogName, source = "rp") => {
  if (source === "gbgb") {
    return fetchGBGBDogLastRace(dogName, 5000);
  }
  const rp = await fetchRPDogLastRace(dogName);
  if (rp) return rp;
  return fetchGBGBDogLastRace(dogName, 2500);
};

// Fetch both Trap 1 & Trap 2 form for a race via selected source
const fetchRacePairForm = async (race, rpIndex, source = "rp") => {
  const { trap1Dog, trap2Dog, venue, time } = race;

  if (source === "gbgb") {
    return Promise.all([
      trap1Dog ? fetchGBGBDogLastRace(trap1Dog, 5000) : Promise.resolve(null),
      trap2Dog ? fetchGBGBDogLastRace(trap2Dog, 5000) : Promise.resolve(null),
    ]);
  }

  const t1Key = normDogName(trap1Dog);
  const t2Key = normDogName(trap2Dog);
  const now = Date.now();

  const getCachedRP = (key) => {
    if (!key) return undefined;
    const c = formCache.get(`rp:${key}`);
    return c && now - c.timestamp < CACHE_TTL_MS ? c.data : undefined;
  };

  let t1 = getCachedRP(t1Key);
  let t2 = getCachedRP(t2Key);

  // If either dog isn't cached yet, try the single Racing Post racecard /form page (gets whole race at once)
  if ((t1Key && t1 === undefined) || (t2Key && t2 === undefined)) {
    const racePath = findRPRacePath(rpIndex, venue, time);
    if (racePath) {
      try {
        const res = await fetchWithTimeout(`${RP_BASE}${racePath}/form`, { headers: RP_HEADERS }, 8000);
        if (res.ok) {
          const html = await res.text();
          const parsedDogs = parseRPRaceFormPage(html);
          for (const [k, data] of parsedDogs.entries()) {
            formCache.set(`rp:${k}`, { data, timestamp: now });
          }
          if (t1Key && parsedDogs.has(t1Key)) t1 = parsedDogs.get(t1Key);
          if (t2Key && parsedDogs.has(t2Key)) t2 = parsedDogs.get(t2Key);
        }
      } catch (err) {
        console.warn(`[get-greyhound-form] RP race form error for ${racePath}:`, err.message);
      }
    }
  }

  // Fallback for any dog still unresolved (e.g. time mismatch or reserve)
  const [resolvedT1, resolvedT2] = await Promise.all([
    t1 !== undefined ? Promise.resolve(t1) : trap1Dog ? fetchDogLastRace(trap1Dog, "rp") : Promise.resolve(null),
    t2 !== undefined ? Promise.resolve(t2) : trap2Dog ? fetchDogLastRace(trap2Dog, "rp") : Promise.resolve(null),
  ]);

  return [resolvedT1, resolvedT2];
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const source = (req.body?.source || req.query?.source) === "gbgb" ? "gbgb" : "rp";
    const races = req.body?.races || [];
    if (!Array.isArray(races) || races.length === 0) {
      const { dogName, venue, distance } = req.query;
      if (dogName) {
        const lastRace = await fetchDogLastRace(dogName, source);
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

    const rpIndex = source === "rp" ? await getRPIndex() : null;
    const results = {};
    const chunkSize = 6;

    for (let i = 0; i < races.length; i += chunkSize) {
      const chunk = races.slice(i, i + chunkSize);
      await Promise.all(
        chunk.map(async (race) => {
          try {
            const { id, venue, distance, raceClass } = race;
            const [t1, t2] = await fetchRacePairForm(race, rpIndex, source);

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
                posText: t1.posText || null,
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
            const recommended = isCDWinner && !trap2GradeDrop;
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
