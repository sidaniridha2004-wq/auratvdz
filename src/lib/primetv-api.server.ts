import { assertSafeUrlResolved } from "@/lib/ssrf-guard";

const FIREBASE_API_KEY =
  process.env.PRIMETV_FIREBASE_API_KEY || "AIzaSyC_5FBCQ6YQFODLseprxggyn6bCEonfBuw";
const FIREBASE_APP_ID =
  process.env.PRIMETV_FIREBASE_APP_ID || "1:4279425740:android:5d10b40557a95920ab8069";
const FIREBASE_PROJECT_ID = process.env.PRIMETV_FIREBASE_PROJECT_ID || "primetv-ott";
const FIREBASE_PACKAGE_NAME = process.env.PRIMETV_PACKAGE_NAME || "primetv.ott";
const FALLBACK_SUPABASE_URL = "https://zochbfirsdspbamdccqm.supabase.co";
const FALLBACK_SUPABASE_KEY = "sb_publishable_CSX1wfAisJ4kroU66f42bg_cAF7M3v3";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const PAGE_SIZE = 1000;
const CACHE_TTL_MS = 5 * 60_000;
const REMOTE_CONFIG_TTL_MS = 60_000;
const LIVE_EVENTS_TTL_MS = 30_000;

type JsonRecord = Record<string, unknown>;

export interface PrimeTvChannel {
  id: string;
  name: string;
  category: string;
  logo: string;
}

interface PrimeTvStream {
  url: string;
  userAgent?: string;
  referer?: string;
}

interface CatalogChannel extends PrimeTvChannel {
  streams: PrimeTvStream[];
}

interface CatalogPackage {
  name: string;
  channels: CatalogChannel[];
}

interface CatalogCache {
  expiresAt: number;
  packages: CatalogPackage[];
}

export interface PrimeTvLiveEvent {
  id: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
}

interface PrimeTvLiveEventWithStreams extends PrimeTvLiveEvent {
  streams: PrimeTvStream[];
}

let remoteConfigCache: { expiresAt: number; entries: JsonRecord } | null = null;
let remoteConfigPending: Promise<JsonRecord> | null = null;
let cache: CatalogCache | null = null;
let pendingLoad: Promise<CatalogPackage[]> | null = null;
let liveEventsCache: { expiresAt: number; events: PrimeTvLiveEventWithStreams[] } | null = null;
let liveEventsPending: Promise<PrimeTvLiveEventWithStreams[]> | null = null;

function cleanString(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text.toLowerCase() === "null" ? "" : text;
}

function configValue(entries: JsonRecord, key: string): string {
  const raw = entries[key];
  if (typeof raw === "string" || typeof raw === "number") return cleanString(raw);
  if (raw && typeof raw === "object" && "value" in raw) return cleanString(raw.value);
  return "";
}

function isActive(record: JsonRecord): boolean {
  return record.is_active === true && record.is_deleted !== true;
}

function validHttpUrl(value: unknown): string {
  const raw = cleanString(value);
  if (!/^https?:\/\//i.test(raw)) return "";
  try {
    const url = new URL(raw);
    if (url.username || url.password) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function fetchJson<T>(rawUrl: string, init?: RequestInit): Promise<T> {
  const url = await assertSafeUrlResolved(rawUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error(`PrimeTV upstream returned ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      throw new Error("PrimeTV upstream response is too large");
    }
    const body = await response.text();
    if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES) {
      throw new Error("PrimeTV upstream response is too large");
    }
    return JSON.parse(body) as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchText(rawUrl: string, headers: HeadersInit): Promise<string> {
  const url = await assertSafeUrlResolved(rawUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error(`PrimeTV upstream returned ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
      throw new Error("PrimeTV upstream response is too large");
    }
    const body = await response.arrayBuffer();
    if (body.byteLength > MAX_RESPONSE_BYTES)
      throw new Error("PrimeTV upstream response is too large");
    return new TextDecoder().decode(body);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchRemoteConfig(): Promise<JsonRecord> {
  const fidBytes = crypto.getRandomValues(new Uint8Array(17));
  fidBytes[0] = 0x70 | (fidBytes[0] & 0x0f);
  const fid = base64Url(fidBytes).slice(0, 22);
  const apiKey = encodeURIComponent(FIREBASE_API_KEY);
  const installation = await fetchJson<JsonRecord>(
    `https://firebaseinstallations.googleapis.com/v1/projects/${encodeURIComponent(FIREBASE_PROJECT_ID)}/installations`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": FIREBASE_API_KEY },
      body: JSON.stringify({
        fid,
        appId: FIREBASE_APP_ID,
        authVersion: "FIS_v2",
        sdkVersion: "a:18.0.0",
      }),
    },
  );
  const authToken = (installation.authToken as JsonRecord | undefined)?.token;
  if (typeof authToken !== "string" || !authToken)
    throw new Error("PrimeTV Firebase installation returned no auth token");

  const response = await fetchJson<JsonRecord>(
    `https://firebaseremoteconfig.googleapis.com/v1/projects/${encodeURIComponent(FIREBASE_PROJECT_ID)}/namespaces/firebase:fetch?key=${apiKey}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-firebase-installations-auth": authToken,
      },
      body: JSON.stringify({
        appId: FIREBASE_APP_ID,
        appInstanceId: cleanString(installation.fid) || fid,
        appInstanceIdToken: authToken,
        packageName: FIREBASE_PACKAGE_NAME,
        languageCode: "en-US",
        sdkVersion: "22.1.0",
      }),
    },
  );
  return response.entries && typeof response.entries === "object"
    ? (response.entries as JsonRecord)
    : {};
}

async function loadRemoteConfig(): Promise<JsonRecord> {
  if (remoteConfigCache && remoteConfigCache.expiresAt > Date.now())
    return remoteConfigCache.entries;
  if (remoteConfigPending) return remoteConfigPending;
  remoteConfigPending = fetchRemoteConfig()
    .catch((error: unknown) => {
      console.warn(
        "[auratv] PrimeTV Remote Config unavailable; using fallback configuration.",
        error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
      );
      return {};
    })
    .then((entries) => {
      remoteConfigCache = { entries, expiresAt: Date.now() + REMOTE_CONFIG_TTL_MS };
      return entries;
    })
    .finally(() => {
      remoteConfigPending = null;
    });
  return remoteConfigPending;
}

function supabaseEndpoints(entries: JsonRecord): Array<{ url: string; key: string }> {
  const endpoints: Array<{ url: string; key: string }> = [];
  for (const [urlKey, keyKey] of [
    ["supabase_url", "supabase_key"],
    ["supabase_url_backup", "supabase_key_backup"],
  ]) {
    const url = validHttpUrl(configValue(entries, urlKey)).replace(/\/+$/, "");
    const key = configValue(entries, keyKey);
    if (url && key && !endpoints.some((endpoint) => endpoint.url === url && endpoint.key === key)) {
      endpoints.push({ url, key });
    }
  }
  if (!endpoints.some((endpoint) => endpoint.url === FALLBACK_SUPABASE_URL)) {
    endpoints.push({ url: FALLBACK_SUPABASE_URL, key: FALLBACK_SUPABASE_KEY });
  }
  return endpoints;
}

async function fetchTable(
  endpoints: Array<{ url: string; key: string }>,
  table: string,
  order: string,
): Promise<JsonRecord[]> {
  let lastError: unknown;
  for (const endpoint of endpoints) {
    try {
      const rows: JsonRecord[] = [];
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const query = new URLSearchParams({
          select: "*",
          order,
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        const batch = await fetchJson<unknown>(`${endpoint.url}/rest/v1/${table}?${query}`, {
          headers: {
            apikey: endpoint.key,
            authorization: `Bearer ${endpoint.key}`,
            accept: "application/json",
          },
        });
        if (!Array.isArray(batch)) throw new Error(`PrimeTV ${table} response was not a list`);
        rows.push(...(batch as JsonRecord[]));
        if (batch.length < PAGE_SIZE) return rows;
      }
    } catch (error) {
      lastError = error;
      console.warn(`[auratv] PrimeTV ${table} source unavailable; trying the next endpoint.`);
    }
  }
  throw new Error(
    `PrimeTV could not load ${table}: ${lastError instanceof Error ? lastError.message : "upstream failure"}`,
  );
}

function channelStreams(channel: JsonRecord, sources: JsonRecord[]): PrimeTvStream[] {
  const output: PrimeTvStream[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    if (!isActive(source)) continue;
    const url = validHttpUrl(source.url);
    if (
      !url ||
      seen.has(url) ||
      cleanString(source.drm_scheme) ||
      cleanString(source.drm_license_url)
    )
      continue;
    seen.add(url);
    output.push({
      url,
      userAgent: cleanString(source.user_agent).slice(0, 512) || undefined,
      referer: validHttpUrl(source.referrer) || undefined,
    });
  }
  const fallback = validHttpUrl(channel.m3u8_url);
  if (fallback && !seen.has(fallback)) output.push({ url: fallback });
  return output;
}

async function loadCatalog(): Promise<CatalogPackage[]> {
  const entries = await loadRemoteConfig();
  const endpoints = supabaseEndpoints(entries);
  const [packages, channels, sources] = await Promise.all([
    fetchTable(endpoints, "packages", "sort_order.asc,name.asc,id.asc"),
    fetchTable(endpoints, "channels", "sort_order.asc,channel_number.asc,name.asc,id.asc"),
    fetchTable(endpoints, "channel_sources", "channel_id.asc,sort_order.asc,name.asc,id.asc"),
  ]);
  const sourcesByChannel = new Map<string, JsonRecord[]>();
  for (const source of sources) {
    const channelId = cleanString(source.channel_id);
    if (!channelId) continue;
    const list = sourcesByChannel.get(channelId) ?? [];
    list.push(source);
    sourcesByChannel.set(channelId, list);
  }
  const channelsByPackage = new Map<string, JsonRecord[]>();
  for (const channel of channels) {
    const packageId = cleanString(channel.package_id);
    if (!packageId || !isActive(channel)) continue;
    const list = channelsByPackage.get(packageId) ?? [];
    list.push(channel);
    channelsByPackage.set(packageId, list);
  }

  return packages.flatMap((pkg) => {
    if (!isActive(pkg)) return [];
    const name = cleanString(pkg.name) || "Other";
    const pkgChannels = channelsByPackage.get(cleanString(pkg.id)) ?? [];
    const playable = pkgChannels.flatMap((channel): CatalogChannel[] => {
      const id = cleanString(channel.id);
      if (!/^[a-z0-9-]{1,60}$/.test(id)) return [];
      const streams = channelStreams(channel, sourcesByChannel.get(id) ?? []);
      if (!streams.length) return [];
      return [
        {
          id,
          name: cleanString(channel.name) || "Channel",
          category: name,
          logo: validHttpUrl(channel.logo_url),
          streams,
        },
      ];
    });
    return playable.length ? [{ name, channels: playable }] : [];
  });
}

export async function getPrimeTvCatalog(): Promise<CatalogPackage[]> {
  if (cache && Date.now() < cache.expiresAt) return cache.packages;
  if (pendingLoad) return pendingLoad;
  pendingLoad = loadCatalog();
  try {
    const packages = await pendingLoad;
    cache = { expiresAt: Date.now() + CACHE_TTL_MS, packages };
    return packages;
  } finally {
    pendingLoad = null;
  }
}

export async function getPrimeTvStreams(channelId: string): Promise<PrimeTvStream[]> {
  const catalog = await getPrimeTvCatalog();
  for (const pkg of catalog) {
    const channel = pkg.channels.find((item) => item.id === channelId);
    if (channel) return channel.streams;
  }
  return [];
}

export async function getPrimeTvStream(channelId: string): Promise<PrimeTvStream | null> {
  return (await getPrimeTvStreams(channelId))[0] ?? null;
}

export async function getPrimeTvChannels(): Promise<PrimeTvChannel[]> {
  const catalog = await getPrimeTvCatalog();
  return catalog.flatMap((pkg) =>
    pkg.channels.map(({ id, name, category, logo }) => ({ id, name, category, logo })),
  );
}

function decodeHtml(value: string): string {
  const named: Record<string, string> = {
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
      return named[entity.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function attribute(attributes: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return attributes.match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])(.*?)\\1`, "i"))?.[2] ?? "";
}

function eventCards(
  html: string,
  base: URL,
): Array<{ id: string; homeTeam: string; awayTeam: string; competition: string; url: string }> {
  const matches: Array<{
    id: string;
    homeTeam: string;
    awayTeam: string;
    competition: string;
    url: string;
  }> = [];
  const seen = new Set<string>();
  const cardPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(cardPattern)) {
    const [, attributes, content] = match;
    if (!/\bfootfy-event-card\b/i.test(attribute(attributes, "class"))) continue;
    if (attribute(attributes, "data-api-status").toLowerCase() !== "live") continue;
    const href = attribute(attributes, "href");
    let url: URL;
    try {
      url = new URL(decodeHtml(href), base);
    } catch {
      continue;
    }
    const id = url.searchParams.get("id") ?? "";
    if (
      !/^\d{1,20}$/.test(id) ||
      !/\/match\.php$/i.test(url.pathname) ||
      url.origin !== base.origin ||
      seen.has(id)
    )
      continue;
    seen.add(id);

    const teamNames = [
      ...content.matchAll(
        /<div\b[^>]*class=["'][^"']*\bfootfy-event-team\b[^"']*["'][^>]*>[\s\S]*?<span\b[^>]*>([\s\S]*?)<\/span>/gi,
      ),
    ]
      .map((team) => decodeHtml(team[1].replace(/<[^>]*>/g, "")))
      .filter(Boolean)
      .slice(0, 2);
    if (teamNames.length < 2) continue;
    const competitionMatch = content.match(
      /<div\b[^>]*class=["'][^"']*\bfootfy-event-league\b[^"']*["'][^>]*>[\s\S]*?<span\b[^>]*>([\s\S]*?)<\/span>/i,
    );
    matches.push({
      id,
      homeTeam: teamNames[0],
      awayTeam: teamNames[1],
      competition: competitionMatch
        ? decodeHtml(competitionMatch[1].replace(/<[^>]*>/g, ""))
        : "Live sports",
      url: url.toString(),
    });
  }
  return matches;
}

function extractJsonObject(source: string): JsonRecord | null {
  const assignment = /\bconst\s+config\s*=\s*/.exec(source);
  if (!assignment) return null;
  const start = source.indexOf("{", assignment.index + assignment[0].length);
  if (start < 0) return null;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const parsed: unknown = JSON.parse(source.slice(start, i + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as JsonRecord)
          : null;
      }
    }
  }
  return null;
}

function liveEventStreams(config: JsonRecord, referer: string): PrimeTvStream[] {
  if (!Array.isArray(config.streams)) return [];
  const seen = new Set<string>();
  return config.streams.flatMap((raw): PrimeTvStream[] => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const stream = raw as JsonRecord;
    if (cleanString(stream.type).toLowerCase() === "iframe") return [];
    const parts = cleanString(stream.url).split("|");
    const url = validHttpUrl(parts[0]);
    if (!url || !/\.m3u8?(?:$|[?#])/i.test(url) || seen.has(url)) return [];
    const drm = stream.drm;
    if (drm && typeof drm === "object" && Object.keys(drm as JsonRecord).length > 0) return [];
    seen.add(url);
    let userAgent: string | undefined;
    let streamReferer = referer;
    for (const part of parts.slice(1)) {
      const separator = part.indexOf("=");
      if (separator <= 0) continue;
      const key = part.slice(0, separator).trim().toLowerCase();
      const value = part
        .slice(separator + 1)
        .trim()
        .slice(0, 512);
      if (key === "user-agent" && value) userAgent = value;
      if ((key === "referer" || key === "referrer") && validHttpUrl(value))
        streamReferer = validHttpUrl(value);
    }
    return [{ url, userAgent, referer: streamReferer }];
  });
}

async function loadLiveEvents(): Promise<PrimeTvLiveEventWithStreams[]> {
  const entries = await loadRemoteConfig();
  if (configValue(entries, "live_events_enabled").toLowerCase() === "false") return [];
  const configuredBase = validHttpUrl(
    configValue(entries, "live_events_base_url") || "https://footfytv.my",
  );
  if (!configuredBase) throw new Error("PrimeTV live events base URL is invalid");
  const base = new URL(configuredBase);
  const homepage = new URL("/", base);
  const page = await fetchText(homepage.toString(), {
    accept: "text/html,application/xhtml+xml",
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  });
  const cards = eventCards(page, base).slice(0, 40);
  let next = 0;
  const resolved: PrimeTvLiveEventWithStreams[] = [];
  const worker = async () => {
    while (next < cards.length) {
      const card = cards[next++];
      try {
        const matchPage = await fetchText(card.url, {
          accept: "text/html,application/xhtml+xml",
          referer: homepage.toString(),
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        });
        const config = extractJsonObject(matchPage);
        if (!config) continue;
        const streams = liveEventStreams(config, homepage.toString());
        if (streams.length) resolved.push({ ...card, streams });
      } catch (error) {
        console.warn(
          `[auratv] PrimeTV live event ${card.id} unavailable.`,
          error instanceof Error ? error.message.slice(0, 160) : "upstream failure",
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, cards.length) }, () => worker()));
  return resolved;
}

export async function getPrimeTvLiveEvents(): Promise<PrimeTvLiveEvent[]> {
  if (liveEventsCache && liveEventsCache.expiresAt > Date.now()) {
    return liveEventsCache.events.map(({ streams: _streams, ...event }) => event);
  }
  if (liveEventsPending) {
    const events = await liveEventsPending;
    return events.map(({ streams: _streams, ...event }) => event);
  }
  liveEventsPending = loadLiveEvents();
  try {
    const events = await liveEventsPending;
    liveEventsCache = { events, expiresAt: Date.now() + LIVE_EVENTS_TTL_MS };
    return events.map(({ streams: _streams, ...event }) => event);
  } finally {
    liveEventsPending = null;
  }
}

export async function getPrimeTvLiveEventStreams(eventId: string): Promise<PrimeTvStream[]> {
  if (!/^\d{1,20}$/.test(eventId)) return [];
  await getPrimeTvLiveEvents();
  const event = liveEventsCache?.events.find((item) => item.id === eventId);
  return event?.streams ?? [];
}

export async function getPrimeTvLiveEventStream(eventId: string): Promise<PrimeTvStream | null> {
  return (await getPrimeTvLiveEventStreams(eventId))[0] ?? null;
}
