// Reads the feeds in sources.json and writes headlines.json.
// Run with: node fetch-headlines.mjs   (no packages to install)
import { readFile, writeFile } from "node:fs/promises";

const here = (name) => new URL(name, import.meta.url);
const settings = JSON.parse(await readFile(here("sources.json"), "utf8"));

let previous = {};
try { previous = JSON.parse(await readFile(here("headlines.json"), "utf8")); } catch {}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };
const decode = (text) => text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, code) => {
  if (code[0] !== "#") return NAMED[code] ?? whole;
  const hex = code[1].toLowerCase() === "x";
  return String.fromCodePoint(parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10));
});
const clean = (text = "") => decode(text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).replace(/\s+/g, " ").trim();
const tag = (xml, name) => clean(xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1]);

// Handles both RSS (<item>) and Atom (<entry>).
function parseFeed(xml, source) {
  return [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)].map(([block]) => {
    const link = tag(block, "link") || decode(block.match(/<link[^>]*href="([^"]+)"/)?.[1] ?? "");
    const date = new Date(tag(block, "pubDate") || tag(block, "published") || tag(block, "updated"));
    return { title: tag(block, "title"), url: link.replace(/^http:/, "https:"), source, date };
  }).filter((item) => item.title && item.url.startsWith("https://"));
}

const time = (item) => item.date.getTime() || 0;

async function readSource({ name, feed }) {
  const response = await fetch(feed, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "MorningPage/0.2" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const items = parseFeed(await response.text(), name).sort((a, b) => time(b) - time(a));
  if (!items.length) throw new Error("no headlines in feed");
  return items;
}

// Take turns between sources so one busy site cannot fill the whole note, then show newest first.
function pick(lists, count) {
  const chosen = [];
  for (let round = 0; chosen.length < count && lists.some((list) => round < list.length); round++) {
    const turn = lists.map((list) => list[round]).filter(Boolean).sort((a, b) => time(b) - time(a));
    chosen.push(...turn.slice(0, count - chosen.length));
  }
  return chosen.sort((a, b) => time(b) - time(a));
}

const format = (date) => Number.isNaN(date.getTime()) ? "" :
  date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Warsaw" });

const output = {};
await Promise.all(Object.entries(settings.sections).map(async ([id, sources]) => {
  const results = await Promise.allSettled(sources.map(readSource));
  const lists = [], failed = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") lists.push(result.value);
    else {
      failed.push(sources[i].name);
      console.warn(`${id}: ${sources[i].name} failed (${result.reason.message})`);
    }
  });

  const note = failed.length ? `Could not load ${failed.join(", ")} this time.` : "";
  if (lists.length) {
    const items = pick(lists, settings.perSection).map(({ title, url, source, date }) => ({ title, url, source, when: format(date) }));
    output[id] = { items, updated: new Date().toISOString(), note };
  } else {
    // Every source failed: keep the older headlines, with their older time stamp.
    output[id] = { items: previous[id]?.items ?? [], updated: previous[id]?.updated ?? null, note };
  }
  console.log(`${id}: ${output[id].items.length} headlines`);
}));

// Daily message: Suba Asna's menu lists a Gospel reference for each date, with a page per day
// whose address is not always written the same way (/dec19-2026/, /20-dec-2026/).
// We keep only the reference and links, never their text.
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const GOSPELS = { "මතෙව්": 40, "මාර්ක්": 41, "ලූක්": 42, "ජොහාන්": 43 }; // book numbers on wordproject.org

function warsawDate() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", day: "2-digit", month: "numeric", year: "numeric" })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  return parts;
}

const bibleLink = (book, chapter, verse) =>
  GOSPELS[book] ? `https://www.wordproject.org/bibles/si/${GOSPELS[book]}/${chapter}.htm#${verse}` : "";

async function readDaily() {
  const parts = warsawDate();
  const month = MONTHS[parts.month - 1], day = Number(parts.day);
  const slug = `(?:${month}-?0?${day}|0?${day}-?${month})-${parts.year}`;
  const page = settings.daily.page;
  const response = await fetch(page, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "MorningPage/0.2" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const link = html.match(new RegExp(`<a href="(https://www\\.subaasna\\.com/${slug}/)">([^<]+)</a>`));
  if (!link) throw new Error(`no reading listed for ${day} ${month} ${parts.year}`);
  const text = clean(link[2]);
  const ref = text.match(/ශු\.\s*(\S+)\s*(\d+)\s*:\s*(\d+)\s*[–-]?\s*(\d+)?(.*)$/);
  if (!ref) throw new Error(`could not read the reference in "${text}"`);
  const [, book, chapter, verse] = ref;
  return {
    ref: text.slice(text.indexOf("ශු.")),
    subaUrl: link[1],
    bibleUrl: bibleLink(book, chapter, verse),
    date: `${parts.year}-${parts.month.padStart(2, "0")}-${parts.day}`
  };
}

// Backup for days when Suba Asna is down or has not posted: Evangelizo's reader gives the same
// Catholic Gospel reference in English, for example "Luke 1,26-38." We keep only the reference.
const ENGLISH_GOSPELS = { Matt: "මතෙව්", Mark: "මාර්ක්", Luke: "ලූක්", John: "ජොහාන්" };

async function readDailyBackup() {
  const { year, month, day } = warsawDate();
  const mm = month.padStart(2, "0");
  const query = new URLSearchParams({ date: `${year}${mm}${day}`, type: "reading_st", lang: "AM", content: "GSP" });
  const response = await fetch(`${settings.daily.backupFeed}?${query}`, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "MorningPage/0.4" } });
  if (!response.ok) throw new Error(`backup HTTP ${response.status}`);
  const text = clean((await response.text()).replace(/<[^>]*>/g, ""));
  const match = text.match(/^(Matt|Mark|Luke|John)\w*\s+((\d+),(\d+)[\d,.\-–a-z]*)$/);
  if (!match) throw new Error(`could not read the backup reference in "${text.slice(0, 60)}"`);
  const [, english, numbers, chapter, verse] = match;
  const book = ENGLISH_GOSPELS[english];
  // "1,6-8.19-28." becomes "1 : 6 – 8, 19 – 28"
  const verses = numbers.replace(/\.$/, "").replace(/,/g, " : ").replace(/\./g, ", ").replace(/[-–]/g, " – ");
  return {
    ref: `ශු. ${book} ${verses}`,
    sourceName: "Evangelizo",
    sourceUrl: `${settings.daily.backupPage}/${year}-${mm}-${day}`,
    bibleUrl: bibleLink(book, chapter, verse),
    date: `${year}-${mm}-${day}`
  };
}

try {
  output.daily = await readDaily().catch((error) => {
    console.warn(`daily: Suba Asna failed (${error.message}), trying the backup`);
    return readDailyBackup();
  });
  console.log(`daily: ${output.daily.ref}`);
} catch (error) {
  console.warn(`daily failed (${error.message})`);
  output.daily = { note: "Could not find today's reading this time." };
}

const ordered = Object.fromEntries([...Object.keys(settings.sections), "daily"].map((id) => [id, output[id]]));
await writeFile(here("headlines.json"), JSON.stringify(ordered, null, 2) + "\n");
