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

function warsawDate() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", day: "2-digit", month: "numeric", year: "numeric" })
    .formatToParts(new Date()).map((p) => [p.type, p.value]));
  return parts;
}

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
  return {
    ref: text.slice(text.indexOf("ශු.")),
    subaUrl: link[1],
    date: `${parts.year}-${parts.month.padStart(2, "0")}-${parts.day}`
  };
}

// Readings for the coming weeks, so the page can change to the new day by itself even when a
// refresh is late or a site is down. Evangelizo's reader gives the Catholic Gospel reference in
// English, for example "Luke 1,26-38." We keep only the reference.
const DAYS_AHEAD = 21;
const ENGLISH_GOSPELS = { Matt: "මතෙව්", Mark: "මාර්ක්", Luke: "ලූක්", John: "ජොහාන්" };

async function readReference(date) {
  const query = new URLSearchParams({ date: date.replaceAll("-", ""), type: "reading_st", lang: "AM", content: "GSP" });
  const response = await fetch(`${settings.daily.backupFeed}?${query}`, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "MorningPage/0.4" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = clean((await response.text()).replace(/<[^>]*>/g, ""));
  const match = text.match(/^(Matt|Mark|Luke|John)\w*\s+(\d+,\d+[\d,.\-–a-z]*)$/);
  if (!match) throw new Error(`could not read "${text.slice(0, 60)}"`);
  // "1,6-8.19-28." becomes "1 : 6 – 8, 19 – 28"
  const verses = match[2].replace(/\.$/, "").replace(/,/g, " : ").replace(/\./g, ", ").replace(/[-–]/g, " – ");
  return `ශු. ${ENGLISH_GOSPELS[match[1]]} ${verses}`;
}

async function readAhead() {
  const { year, month, day } = warsawDate();
  const start = Date.UTC(year, month - 1, day);
  const known = previous.readings?.days ?? {};
  const days = {};
  let failures = 0;
  for (let i = 0; i < DAYS_AHEAD; i++) {
    const date = new Date(start + i * 864e5).toISOString().slice(0, 10);
    // Days we already have are kept, so a normal morning asks for only one new day.
    if (known[date]) { days[date] = known[date]; continue; }
    if (failures >= 3) continue;
    try { days[date] = await readReference(date); }
    catch (error) { failures++; console.warn(`reading for ${date} failed (${error.message})`); }
  }
  return { sourceName: "Evangelizo", page: settings.daily.backupPage, days };
}

output.readings = await readAhead();
console.log(`readings: ${Object.keys(output.readings.days).length} days ready`);
try {
  output.daily = await readDaily();
  console.log(`daily from Suba Asna: ${output.daily.ref}`);
} catch (error) {
  output.daily = null;
  console.warn(`Suba Asna failed (${error.message}); the page will use the stored readings`);
}

const ordered = Object.fromEntries([...Object.keys(settings.sections), "daily", "readings"].map((id) => [id, output[id]]));
await writeFile(here("headlines.json"), JSON.stringify(ordered, null, 2) + "\n");
