import { assertSafeUrlResolved } from "./ssrf-guard";

const API_HOSTS = ["api-en.ysscores.com", "api-ar.ysscores.com"] as const;
const WEB_HOST = "www.ysscores.com";
const FIXTURE_FILTERS = "/%5B%2299376%22,%22408340%22%5D/%5B%5D/%5B%228633%22%5D/D/180";
const TIME_ZONE = "Africa/Algiers";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const API_CACHE_TTL_MS = 60_000;
const HTML_CACHE_TTL_MS = 120_000;
const MATCH_DETAILS_TTL_MS = 10 * 60_000;

type JsonRecord = Record<string, unknown>;

export interface YsscoresFixture {
  id: string;
  homeTeam: string;
  homeLogo: string;
  awayTeam: string;
  awayLogo: string;
  competition: string;
  competitionLogo: string;
  kickoff: number;
  status: "live" | "soon" | "finished" | "unknown";
  score: string;
  channel: string;
  commentator: string;
  url: string;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const apiCache = new Map<string, CacheEntry<YsscoresFixture[]>>();
const htmlCache = new Map<string, CacheEntry<YsscoresFixture[]>>();
const pendingApi = new Map<string, Promise<YsscoresFixture[]>>();
const pendingHtml = new Map<string, Promise<YsscoresFixture[]>>();
const matchDetailsCache = new Map<string, CacheEntry<{ channel: string; commentator: string }>>();
const pendingMatchDetails = new Map<string, Promise<{ channel: string; commentator: string }>>();

function dateKey(timestamp: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return value.toISOString().slice(0, 10);
}

export function ysscoresTargetDate(day: "today" | "yesterday" | "tomorrow" | "home"): string {
  const offset = day === "yesterday" ? -1 : day === "tomorrow" ? 1 : 0;
  return addDays(dateKey(Date.now()), offset);
}

function cleanText(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim();
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
    "#39": "'",
  };
  return value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return entities[entity.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function htmlText(value: string): string {
  return decodeHtml(value.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<[^>]*>/g, " "));
}

function attribute(attributes: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return decodeHtml(
    attributes.match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])(.*?)\\1`, "i"))?.[2] ?? "",
  );
}

function imageUrl(value: unknown, folder: "teams/64" | "championship/48"): string {
  const raw = cleanText(value);
  if (!raw) return "";
  if (/^https:\/\/imgs\.ysscores\.com\/(?:teams|championship)\//i.test(raw)) return raw;
  if (!/^[\w.-]+$/.test(raw)) return "";
  return `https://imgs.ysscores.com/${folder}/${raw}`;
}

function timestampSeconds(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.floor(numeric > 10_000_000_000 ? numeric / 1000 : numeric);
}

function matchPageUrl(id: string, homeTeam: string, awayTeam: string): string {
  const slug = `${homeTeam}-vs-${awayTeam}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `https://${WEB_HOST}/en/match/${id}/${slug || "match"}`;
}

function statusFromCode(value: unknown): YsscoresFixture["status"] {
  const status = Number(value);
  if (status === 0) return "soon";
  if (status === 1 || status === 2) return "live";
  if (status === 3) return "finished";
  return "unknown";
}

function fieldText(record: JsonRecord, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" || typeof value === "number") {
      const text = cleanText(value);
      if (text) return text;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = fieldText(value as JsonRecord, ["title", "name", "value", "text"]);
      if (nested) return nested;
    }
  }
  return "";
}

function channelInfo(value: unknown): { channel: string; commentator: string } {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  let channel = "";
  let commentator = "";
  for (const raw of values) {
    if (typeof raw === "string") {
      channel ||= cleanText(raw);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as JsonRecord;
    channel ||= fieldText(record, ["channel", "channel_name", "station", "title", "name"]);
    commentator ||= fieldText(record, [
      "commentator",
      "commentator_name",
      "commentary",
      "commenter",
      "comm",
    ]);
  }
  return { channel, commentator };
}

function normalizeApiFixture(raw: unknown): YsscoresFixture | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as JsonRecord;
  const id = cleanText(record.match_id);
  const home =
    record.home_team && typeof record.home_team === "object"
      ? (record.home_team as JsonRecord)
      : {};
  const away =
    record.away_team && typeof record.away_team === "object"
      ? (record.away_team as JsonRecord)
      : {};
  const competition =
    record.championship && typeof record.championship === "object"
      ? (record.championship as JsonRecord)
      : {};
  const kickoff = timestampSeconds(record.match_timestamp);
  const homeTeam = fieldText(home, ["title", "name"]);
  const awayTeam = fieldText(away, ["title", "name"]);
  if (!/^\d{1,20}$/.test(id) || !homeTeam || !awayTeam || !kickoff) return null;

  const commentary = channelInfo(record.channel_commm);
  return {
    id,
    homeTeam,
    homeLogo: imageUrl(home.image, "teams/64"),
    awayTeam,
    awayLogo: imageUrl(away.image, "teams/64"),
    competition: fieldText(competition, ["title", "name"]) || "Football",
    competitionLogo: imageUrl(competition.image, "championship/48"),
    kickoff,
    status: statusFromCode(record.status),
    score: `${cleanText(record.home_scores) || "0"}-${cleanText(record.away_scores) || "0"}`,
    channel: commentary.channel,
    commentator: commentary.commentator,
    url: matchPageUrl(id, homeTeam, awayTeam),
  };
}

function parseHtmlFixtures(html: string, date: string): YsscoresFixture[] {
  const fixtures: YsscoresFixture[] = [];
  const seen = new Set<string>();
  const anchors = html.matchAll(
    /<a\b([^>]*\bmatch_id\s*=\s*(["'])\d{1,20}\2[^>]*)>([\s\S]*?)<\/a>/gi,
  );
  for (const [, attributes, , content] of anchors) {
    const id = attribute(attributes, "match_id");
    const homeTeam = attribute(attributes, "home_name");
    const awayTeam = attribute(attributes, "away_name");
    if (!/^\d{1,20}$/.test(id) || !homeTeam || !awayTeam || seen.has(id)) continue;
    seen.add(id);

    const className = attribute(attributes, "class").toLowerCase();
    const statusText = htmlText(
      content.match(
        /<span\b[^>]*class=["'][^"']*result-status-text[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
      )?.[1] ?? "",
    ).toLowerCase();
    let status: YsscoresFixture["status"] = "soon";
    if (className.includes("live-match")) status = "live";
    else if (
      className.includes("stopped-match") ||
      className.includes("match-with-result") ||
      /\b(full time|finished|ended|ft|aet|pen)\b/.test(statusText)
    ) {
      status = "finished";
    } else if (/\b(cancelled|canceled|postponed|abandoned)\b/.test(statusText)) {
      status = "unknown";
    }

    const homeScore =
      content.match(
        /<span\b[^>]*class=["'][^"']*first-team-result[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
      )?.[1] ?? "";
    const awayScore =
      content.match(
        /<span\b[^>]*class=["'][^"']*second-team-result[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
      )?.[1] ?? "";
    const channel = htmlText(
      content.match(
        /<(?:a|span|div)\b[^>]*class=["'][^"']*channel[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|span|div)>/i,
      )?.[1] ?? "",
    );
    const commentator = htmlText(
      content.match(
        /<(?:a|span|div)\b[^>]*class=["'][^"']*comment(?:er|ator)[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|span|div)>/i,
      )?.[1] ?? "",
    );
    const url = `https://${WEB_HOST}/en/match/${id}`;
    const dateTime = htmlText(
      content.match(/<b\b[^>]*class=["'][^"']*match-date[^"']*["'][^>]*>([\s\S]*?)<\/b>/i)?.[1] ??
        "",
    );
    const time = /(\d{1,2}):(\d{2})/.exec(dateTime);
    const kickoff = time
      ? Math.floor(
          new Date(`${date}T${time[1].padStart(2, "0")}:${time[2]}:00+03:00`).getTime() / 1000,
        )
      : Math.floor(new Date(`${date}T12:00:00+03:00`).getTime() / 1000);

    fixtures.push({
      id,
      homeTeam,
      homeLogo: imageUrl(attribute(attributes, "home_image"), "teams/64"),
      awayTeam,
      awayLogo: imageUrl(attribute(attributes, "away_image"), "teams/64"),
      competition: attribute(attributes, "champ_title") || "Football",
      competitionLogo: imageUrl(attribute(attributes, "champ_img"), "championship/48"),
      kickoff,
      status,
      score:
        homeScore || awayScore ? `${htmlText(homeScore) || "0"}-${htmlText(awayScore) || "0"}` : "",
      channel,
      commentator,
      url,
    });
  }
  return fixtures;
}

export function parseYsscoresMatchDetails(html: string): { channel: string; commentator: string } {
  let channel = "";
  let commentator = "";
  const items = html.matchAll(
    /<div\b[^>]*class=["'][^"']*\bmatch-info-item\b[^"']*["'][^>]*>\s*<div\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<div\b[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi,
  );
  for (const [, rawTitle, rawContent] of items) {
    const title = htmlText(rawTitle).toLowerCase();
    const content = htmlText(rawContent);
    if (title.includes("channel")) channel ||= content;
    if (title.includes("commentator") || title.includes("commenter")) commentator ||= content;
  }
  return { channel, commentator };
}

async function fetchAllowedText(
  rawUrl: string,
  allowedHosts: readonly string[],
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
): Promise<string> {
  let current = rawUrl;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      const url = await assertSafeUrlResolved(current);
      if (!allowedHosts.includes(url.hostname.toLowerCase())) {
        throw new Error("YS Scores redirected to an untrusted host");
      }
      const response = await fetch(url, {
        headers: {
          accept: "application/json,text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9,ar;q=0.8",
          referer: `https://${WEB_HOST}/en/fixtures`,
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        },
        redirect: "manual",
        signal: controller.signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location || redirects === 3) throw new Error("YS Scores redirect limit exceeded");
        current = new URL(location, url).toString();
        continue;
      }
      if (!response.ok) throw new Error(`YS Scores returned ${response.status}`);
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        throw new Error("YS Scores response is too large");
      }
      const body = await response.arrayBuffer();
      if (body.byteLength > MAX_RESPONSE_BYTES) throw new Error("YS Scores response is too large");
      return new TextDecoder().decode(body);
    }
    throw new Error("YS Scores redirect limit exceeded");
  } finally {
    clearTimeout(timeout);
  }
}

function cached<T>(
  cache: Map<string, CacheEntry<T>>,
  pending: Map<string, Promise<T>>,
  key: string,
  ttl: number,
  loader: () => Promise<T>,
): Promise<T> {
  const entry = cache.get(key);
  if (entry && entry.expiresAt > Date.now()) return Promise.resolve(entry.value);
  const current = pending.get(key);
  if (current) return current;
  const request = loader()
    .then((value) => {
      cache.set(key, { value, expiresAt: Date.now() + ttl });
      return value;
    })
    .finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

async function fetchApiDate(date: string): Promise<YsscoresFixture[]> {
  return cached(apiCache, pendingApi, date, API_CACHE_TTL_MS, async () => {
    let lastError: unknown;
    for (const host of API_HOSTS) {
      try {
        const body = await fetchAllowedText(
          `https://${host}/api/matches/matches_date_get/${date}${FIXTURE_FILTERS}`,
          [host],
        );
        const payload: unknown = JSON.parse(body);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("YS Scores returned an invalid fixture response");
        }
        const record = payload as JsonRecord;
        if (record.status !== true || !Array.isArray(record.data)) {
          throw new Error("YS Scores fixture response was unsuccessful");
        }
        return record.data
          .map(normalizeApiFixture)
          .filter((fixture): fixture is YsscoresFixture => fixture !== null);
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(
      `YS Scores API unavailable: ${lastError instanceof Error ? lastError.message : "upstream failure"}`,
    );
  });
}

async function fetchHtmlDate(date: string): Promise<YsscoresFixture[]> {
  return cached(htmlCache, pendingHtml, date, HTML_CACHE_TTL_MS, async () => {
    const html = await fetchAllowedText(
      `https://${WEB_HOST}/en/fixtures?date=${encodeURIComponent(date)}`,
      [WEB_HOST],
    );
    return parseHtmlFixtures(html, date);
  });
}

async function fetchMatchDetails(
  fixture: YsscoresFixture,
): Promise<{ channel: string; commentator: string }> {
  const cachedDetails = matchDetailsCache.get(fixture.id);
  if (cachedDetails && cachedDetails.expiresAt > Date.now()) return cachedDetails.value;
  const pending = pendingMatchDetails.get(fixture.id);
  if (pending) return pending;

  const request = fetchAllowedText(fixture.url, [WEB_HOST], 8_000)
    .then(parseYsscoresMatchDetails)
    .catch(() => ({ channel: "", commentator: "" }))
    .then((details) => {
      matchDetailsCache.set(fixture.id, {
        value: details,
        expiresAt: Date.now() + (details.channel ? MATCH_DETAILS_TTL_MS : 30_000),
      });
      return details;
    })
    .finally(() => pendingMatchDetails.delete(fixture.id));
  pendingMatchDetails.set(fixture.id, request);
  return request;
}

async function enrichMissingBroadcasters(fixtures: YsscoresFixture[]): Promise<YsscoresFixture[]> {
  const candidates = fixtures
    .filter(
      (fixture) => !fixture.channel && (fixture.status === "live" || fixture.status === "soon"),
    )
    .slice(0, 40);
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const fixture = candidates[next++];
      const details = await fetchMatchDetails(fixture);
      fixture.channel = details.channel;
      fixture.commentator ||= details.commentator;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
  return fixtures;
}

async function fixturesForSourceDate(date: string, targetDate: string): Promise<YsscoresFixture[]> {
  let apiFixtures: YsscoresFixture[] | null = null;
  try {
    apiFixtures = await fetchApiDate(date);
  } catch (error) {
    console.warn(
      "[auratv] YS Scores API unavailable; using its HTML fixtures feed.",
      error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
    );
  }

  if (apiFixtures?.length) {
    const targetFixtures = apiFixtures.filter(
      (fixture) => dateKey(fixture.kickoff * 1000) === targetDate,
    );
    if (targetFixtures.every((fixture) => fixture.channel)) return targetFixtures;
    try {
      const htmlFixtures = await fetchHtmlDate(date);
      const detailsById = new Map(htmlFixtures.map((fixture) => [fixture.id, fixture]));
      const enriched = targetFixtures.map((fixture) => {
        const details = detailsById.get(fixture.id);
        if (!details) return fixture;
        return {
          ...fixture,
          channel: fixture.channel || details.channel,
          commentator: fixture.commentator || details.commentator,
          url: details.url || fixture.url,
        };
      });
      return enrichMissingBroadcasters(enriched);
    } catch (error) {
      console.warn(
        "[auratv] YS Scores broadcaster details unavailable.",
        error instanceof Error ? error.message.slice(0, 160) : "upstream failure",
      );
      return enrichMissingBroadcasters(targetFixtures);
    }
  }

  try {
    const htmlFixtures = await fetchHtmlDate(date);
    return enrichMissingBroadcasters(
      htmlFixtures.filter((fixture) => dateKey(fixture.kickoff * 1000) === targetDate),
    );
  } catch (error) {
    if (apiFixtures) return [];
    throw error;
  }
}

export async function getYsscoresFixtures(
  day: "today" | "yesterday" | "tomorrow" | "home",
): Promise<YsscoresFixture[]> {
  const target = ysscoresTargetDate(day);
  const sourceDates = [target, addDays(target, 1)];
  const results = await Promise.allSettled(
    sourceDates.map((date) => fixturesForSourceDate(date, target)),
  );
  const available = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  if (available.length === 0 && results.every((result) => result.status === "rejected")) {
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )?.reason;
    throw failure instanceof Error ? failure : new Error("YS Scores match feed unavailable");
  }

  const matchesById = new Map<string, YsscoresFixture>();
  for (const fixture of available) {
    if (dateKey(fixture.kickoff * 1000) !== target) continue;
    matchesById.set(fixture.id, fixture);
  }
  const matches = [...matchesById.values()].sort((a, b) => a.kickoff - b.kickoff);
  return enrichMissingBroadcasters(matches);
}
