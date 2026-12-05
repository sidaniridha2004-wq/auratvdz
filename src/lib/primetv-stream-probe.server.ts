import { assertSafeUrlResolved } from "@/lib/ssrf-guard";
import type { ProxyTarget } from "@/lib/stream-sign.server";

const MAX_REDIRECTS = 4;
const DEFAULT_TIMEOUT_MS = 2_000;
const PROBE_RANGE = "bytes=0-8191";

type ProbeOptions = {
  fetcher?: typeof fetch;
  resolveUrl?: typeof assertSafeUrlResolved;
  timeoutMs?: number;
};

export type PrimeTvStreamProbe =
  | { playable: true }
  | { playable: false; reason: string; status?: number };

function isPlayableResponse(contentType: string, prefix: string): PrimeTvStreamProbe {
  const body = prefix.replace(/^\uFEFF/, "").trimStart();
  const isDash =
    contentType.includes("application/dash+xml") ||
    /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?MPD(?:\s|>)/i.test(body);
  const isProtectedDash =
    isDash && /<(?:[\w.-]+:)?ContentProtection(?:\s|\/?>)/i.test(body);
  if (isProtectedDash) return { playable: false, reason: "protected-dash" };

  const isHtml =
    contentType.includes("text/html") || /^<(?:!doctype\s+html|html)(?:\s|>)/i.test(body);
  const isJson =
    contentType.includes("application/json") ||
    contentType.includes("+json") ||
    /^[\[{]/.test(body);
  if (isHtml || isJson) return { playable: false, reason: "non-media-response" };

  const isHls = contentType.includes("mpegurl") || /^#EXTM3U(?:\s|$)/i.test(body);
  const isMediaType =
    contentType.startsWith("video/") ||
    contentType.startsWith("audio/") ||
    contentType.includes("application/octet-stream") ||
    contentType.includes("application/dash+xml");
  if (!body) return { playable: false, reason: "empty-response" };
  if (isHls || isDash || isMediaType) return { playable: true };
  return { playable: false, reason: "unsupported-content-type" };
}

export async function probePrimeTvStream(
  target: ProxyTarget,
  options: ProbeOptions = {},
): Promise<PrimeTvStreamProbe> {
  const fetcher = options.fetcher ?? fetch;
  const resolveUrl = options.resolveUrl ?? assertSafeUrlResolved;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  let current: URL;
  try {
    current = await resolveUrl(target.url);
  } catch {
    return { playable: false, reason: "unsafe-url" };
  }

  const headers: Record<string, string> = {
    accept: "application/vnd.apple.mpegurl, application/dash+xml, video/*, audio/*, application/octet-stream, */*",
    range: PROBE_RANGE,
    "user-agent": target.ua || "Mozilla/5.0",
  };
  if (target.referer) {
    headers.referer = target.referer;
    try {
      headers.origin = new URL(target.referer).origin;
    } catch {
      // The proxy forwards a malformed referer without an Origin header.
    }
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { playable: false, reason: "timeout" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    try {
      const response = await fetcher(current, {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) return { playable: false, reason: "redirect-without-location" };
        try {
          current = await resolveUrl(new URL(location, current).toString());
        } catch {
          return { playable: false, reason: "unsafe-redirect" };
        }
        continue;
      }

      if (!response.ok && response.status !== 206) {
        await response.body?.cancel();
        return { playable: false, reason: "http-error", status: response.status };
      }

      const reader = response.body?.getReader();
      if (!reader) return { playable: false, reason: "empty-response", status: response.status };
      const { value } = await reader.read();
      await reader.cancel();
      const prefix = value ? new TextDecoder().decode(value) : "";
      const result = isPlayableResponse(
        (response.headers.get("content-type") ?? "").toLowerCase(),
        prefix,
      );
      return result.playable ? result : { ...result, status: response.status };
    } catch {
      return { playable: false, reason: controller.signal.aborted ? "timeout" : "network-error" };
    } finally {
      clearTimeout(timer);
    }
  }

  return { playable: false, reason: "too-many-redirects" };
}
