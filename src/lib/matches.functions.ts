import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { findChannelForMatch } from "./match-channel";
import { getPrimeTvChannels, getPrimeTvLiveEvents } from "./primetv-api.server";
import { getYsscoresFixtures, type YsscoresFixture } from "./primetv-events.server";
import type { M3uChannel } from "./m3u-channels";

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
  /** Stable PrimeTV catalog slug matched from the fixture's broadcaster. */
  channelSlug?: string;
  channelLogo?: string;
  commentator: string;
  competition: string;
  url: string;
  source: "primetv" | "yacine";
  watchSlug?: string;
}

type Day = "today" | "yesterday" | "tomorrow" | "home";

const TZ = "Africa/Algiers";

const statusLabelFor = (status: Match["status"]) => {
  if (status === "live") return "Live";
  if (status === "soon") return "Upcoming";
  if (status === "finished") return "Finished";
  return "Status unavailable";
};

const safeLogo = (raw: unknown): string =>
  typeof raw === "string" && /^https:\/\//i.test(raw) ? raw : "";

function primeTvChannels(channels: Awaited<ReturnType<typeof getPrimeTvChannels>>): M3uChannel[] {
  return channels.map((channel) => ({
    slug: `primetv-${channel.id}`,
    name: channel.name,
    group: channel.category,
    logo: safeLogo(channel.logo),
    url: "",
  }));
}

function fixtureToMatch(fixture: YsscoresFixture, channels: M3uChannel[]): Match {
  const resolved = fixture.channel ? findChannelForMatch(fixture.channel, channels) : null;
  const statusLabel = statusLabelFor(fixture.status);
  return {
    id: `primetv-match-${fixture.id}`,
    homeTeam: fixture.homeTeam,
    homeLogo: safeLogo(fixture.homeLogo),
    awayTeam: fixture.awayTeam,
    awayLogo: safeLogo(fixture.awayLogo),
    time: new Intl.DateTimeFormat("en-GB", {
      timeZone: TZ,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(fixture.kickoff * 1000)),
    kickoffIso: new Date(fixture.kickoff * 1000).toISOString(),
    score: fixture.score,
    status: fixture.status,
    statusLabel,
    channel: fixture.channel,
    channelSlug: resolved?.slug,
    channelLogo: safeLogo(resolved?.logo),
    commentator: fixture.commentator,
    competition: fixture.competition,
    url: fixture.url,
    source: "primetv",
  };
}

function teamKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function directEventToMatch(
  event: Awaited<ReturnType<typeof getPrimeTvLiveEvents>>[number],
): Match {
  const now = Math.floor(Date.now() / 1000);
  return {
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
  };
}

export const getMatches = createServerFn({ method: "GET" })
  .inputValidator(
    z.object({
      day: z.enum(["today", "yesterday", "tomorrow", "home"]).default("today"),
    }),
  )
  .handler(async ({ data }) => {
    try {
      const [fixtures, primeChannels] = await Promise.all([
        getYsscoresFixtures(data.day),
        getPrimeTvChannels().catch((error: unknown) => {
          console.warn(
            "[auratv] PrimeTV channel catalog unavailable; match schedules will be shown without playback links.",
            error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
          );
          return [];
        }),
      ]);
      const channels = primeTvChannels(primeChannels);
      const matches = fixtures.map((fixture) => fixtureToMatch(fixture, channels));

      if (data.day === "today" || data.day === "home") {
        try {
          const directEvents = await getPrimeTvLiveEvents();
          for (const event of directEvents) {
            const home = teamKey(event.homeTeam);
            const away = teamKey(event.awayTeam);
            const duplicate = matches.find(
              (match) =>
                (teamKey(match.homeTeam) === home && teamKey(match.awayTeam) === away) ||
                (teamKey(match.homeTeam) === away && teamKey(match.awayTeam) === home),
            );
            if (duplicate) {
              duplicate.watchSlug = `footfy-${event.id}`;
              continue;
            }
            matches.push(directEventToMatch(event));
          }
        } catch (error) {
          console.warn(
            "[auratv] PrimeTV direct live streams unavailable; keeping the YS Scores schedule.",
            error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
          );
        }
      }

      return matches.sort((a, b) => {
        if (a.status === "live" && b.status !== "live") return -1;
        if (b.status === "live" && a.status !== "live") return 1;
        return (
          (a.kickoffIso ? Date.parse(a.kickoffIso) : 0) -
          (b.kickoffIso ? Date.parse(b.kickoffIso) : 0)
        );
      });
    } catch (error) {
      if (data.day === "today" || data.day === "home") {
        try {
          const directEvents = await getPrimeTvLiveEvents();
          if (directEvents.length > 0) return directEvents.map(directEventToMatch);
        } catch (fallbackError) {
          console.warn(
            "[auratv] PrimeTV direct live-event fallback unavailable.",
            fallbackError instanceof Error
              ? fallbackError.message.slice(0, 160)
              : "upstream failure",
          );
        }
      }
      console.error(
        "[auratv] PrimeTV match schedule unavailable.",
        error instanceof Error ? error.message.slice(0, 200) : "upstream failure",
      );
      throw new Error("PrimeTV match schedules are temporarily unavailable.");
    }
  });
