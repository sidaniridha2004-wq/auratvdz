import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { fetchYacineDirectory, fetchYacineEvents } from "./yacine-api.server";
import { discoverYacineConfig } from "./yacine-discovery.server";
import { normaliseChannelName } from "./match-channel";
import { getPrimeTvLiveEvents } from "./primetv-api.server";

export interface Match {
  id: string;
  homeTeam: string;
  homeLogo: string;
  awayTeam: string;
  awayLogo: string;
  time: string;
  kickoffIso: string | null;
  score: string;
  status: "live" | "soon" | "finished" | "unknown";
  statusLabel: string;
  channel: string;
  /** Current rotating Yacine channel id, resolved alongside the event feed. */
  channelId?: string;
  channelLogo?: string;
  commentator: string;
  competition: string;
  url: string;
  source: "primetv" | "yacine";
  watchSlug?: string;
}

type Day = "today" | "yesterday" | "tomorrow" | "home";

const TZ = "Africa/Algiers";

const dateKey = (timestamp: number) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(timestamp));

const targetDateKey = (day: Day) => {
  const offset = day === "yesterday" ? -1 : day === "tomorrow" ? 1 : 0;
  return dateKey(Date.now() + offset * 86_400_000);
};

const statusFor = (start: number, end: number): Match["status"] => {
  const now = Math.floor(Date.now() / 1000);
  if (now < start) return "soon";
  if (!end || now <= end) return "live";
  return "finished";
};

const statusLabelFor = (status: Match["status"]) => {
  if (status === "live") return "Live";
  if (status === "soon") return "Upcoming";
  if (status === "finished") return "Finished";
  return "";
};

const safeLogo = (raw: unknown): string =>
  typeof raw === "string" && /^https:\/\//i.test(raw) ? raw : "";

export const getMatches = createServerFn({ method: "GET" })
  .inputValidator(
    z.object({
      day: z.enum(["today", "yesterday", "tomorrow", "home"]).default("today"),
    }),
  )
  .handler(async ({ data }) => {
    if (data.day === "today" || data.day === "home") {
      try {
        const liveEvents = await getPrimeTvLiveEvents();
        if (liveEvents.length > 0) {
          const now = Math.floor(Date.now() / 1000);
          return liveEvents.map(
            (event): Match => ({
              id: `primetv-event-${event.id}`,
              homeTeam: event.homeTeam,
              homeLogo: "",
              awayTeam: event.awayTeam,
              awayLogo: "",
              time: "Live now",
              kickoffIso: new Date(now * 1000).toISOString(),
              score: "",
              status: "live",
              statusLabel: "Live",
              channel: "PrimeTV Live",
              commentator: "",
              competition: event.competition,
              url: "",
              source: "primetv",
              watchSlug: `footfy-${event.id}`,
            }),
          );
        }
      } catch (error) {
        console.warn(
          "[auratv] PrimeTV match feed unavailable; using the Yacine schedule.",
          error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
        );
      }
    }

    try {
      await discoverYacineConfig();
      // Resolve schedule and channel IDs from the same API generation so a
      // rotated Yacine channel can still be opened from its fixture.
      const [events, directory] = await Promise.all([
        fetchYacineEvents(),
        fetchYacineDirectory().catch(() => null),
      ]);
      const wanted = targetDateKey(data.day === "home" ? "today" : data.day);
      const channelByName = new Map<string, { id: string; logo: string }>();
      for (const channel of directory?.channels ?? []) {
        const key = normaliseChannelName(channel.name);
        if (key && !channelByName.has(key))
          channelByName.set(key, { id: channel.id, logo: channel.logo });
      }

      return events
        .filter((event) => dateKey(event.startTime * 1000) === wanted)
        .map((event): Match => {
          const status = statusFor(event.startTime, event.endTime);
          const resolved = channelByName.get(normaliseChannelName(event.channel));
          return {
            id: `yacine-event-${event.id}`,
            homeTeam: event.home.name,
            homeLogo: safeLogo(event.home.logo),
            awayTeam: event.away.name,
            awayLogo: safeLogo(event.away.logo),
            time: new Intl.DateTimeFormat("en-GB", {
              timeZone: TZ,
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }).format(new Date(event.startTime * 1000)),
            kickoffIso: new Date(event.startTime * 1000).toISOString(),
            score: "",
            status,
            statusLabel: statusLabelFor(status),
            channel: event.channel,
            channelId: resolved?.id,
            channelLogo: safeLogo(resolved?.logo),
            commentator: event.commentary,
            competition: event.competition,
            url: "",
            source: "yacine",
          };
        });
    } catch (error) {
      console.error(
        "[auratv] Both match schedule sources are unavailable:",
        error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
      );
      throw new Error("Match schedules are temporarily unavailable.");
    }
  });
