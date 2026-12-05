import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { PageShell, SideNote } from "@/components/PageShell";
import { ChannelCard } from "@/components/ChannelCard";
import { MatchCard } from "@/components/MatchCard";
import { useChannels } from "@/lib/channels-client";
import { getMatches, type Match } from "@/lib/matches.functions";
import { categoryFor } from "@/lib/channel-category";
import { pageHead } from "@/lib/seo";
import { breadcrumbJsonLd } from "@/lib/site";

const CRUMBS = [
  { name: "Home", path: "/" },
  { name: "Live events", path: "/live" },
];

export const Route = createFileRoute("/live")({
  loader: async () => {
    try {
      return { events: await getMatches({ data: { day: "today" } }), eventError: false };
    } catch {
      return { events: [] as Match[], eventError: true };
    }
  },
  head: () =>
    pageHead({
      title: "Live events and channel directory",
      description:
        "Matches on air right now and coming up, with the broadcasting channel and commentator, plus the full searchable channel directory.",
      path: "/live",
      jsonLd: breadcrumbJsonLd(CRUMBS),
    }),
  component: LivePage,
});

function Notice({ children }: { children: string }) {
  return <div className="tile border-primary p-5 text-[14px]">{children}</div>;
}

function LivePage() {
  const { events, eventError } = Route.useLoaderData();
  const {
    channels: directory,
    source,
    isLoading: directoryLoading,
    error: directoryError,
  } = useChannels();
  const [query, setQuery] = useState("");

  const ordered = useMemo(
    () =>
      [...events].sort(
        (a, b) =>
          Number(b.status === "live") - Number(a.status === "live") ||
          (a.kickoffIso ?? "").localeCompare(b.kickoffIso ?? ""),
      ),
    [events],
  );
  const liveCount = ordered.filter((event) => event.status === "live").length;

  const channels = useMemo(() => {
    const term = query.trim().toLowerCase();
    return directory.filter(
      (item) => !term || `${item.name} ${item.group}`.toLowerCase().includes(term),
    );
  }, [directory, query]);
  const categoryCount = new Set(directory.map((channel) => channel.group)).size;
  const sourceLabel =
    source === "primetv"
      ? "PrimeTV primary"
      : source === "yacine"
        ? "Yacine fallback"
        : "Loading source";

  return (
    <PageShell
      crumbs={CRUMBS}
      kicker={liveCount > 0 ? `${liveCount} on air` : "Schedule"}
      title="Live events"
      lede="Fixtures and broadcaster details come from the PrimeTV event package. Matched broadcasts open through the PrimeTV channel guide; Yacine remains a fallback for the channel directory only."
      aside={
        <>
          <SideNote title="Channel source">
            PrimeTV is the primary channel catalogue. Yacine is used only when PrimeTV is
            unavailable. Browse the{" "}
            <Link to="/" hash="channels" className="underline">
              full channel guide
            </Link>{" "}
            on the front page.
          </SideNote>
          <SideNote title="Something wrong?">
            Check the{" "}
            <Link to="/status" className="underline">
              status page
            </Link>{" "}
            or{" "}
            <Link to="/contact" className="underline">
              tell us
            </Link>
            . We answer within a day.
          </SideNote>
        </>
      }
    >
      <section aria-labelledby="events-h">
        <div className="rule-heavy mb-4 flex items-end justify-between pt-3">
          <h2 id="events-h" className="text-[1.5rem]">
            Matches
          </h2>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn btn-ghost btn-sm"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Refresh
          </button>
        </div>
        {eventError ? (
          <Notice>The PrimeTV match feeds are unavailable. Try again in a minute.</Notice>
        ) : ordered.length ? (
          <div className="grid gap-3 md:grid-cols-2">
            {ordered.map((event) => (
              <MatchCard key={event.id} match={event} />
            ))}
          </div>
        ) : (
          <div className="tile p-8 text-center text-[14px] text-muted-foreground">
            No events are listed right now.
          </div>
        )}
      </section>

      <section aria-labelledby="dir-h" className="mt-12">
        <div className="rule-heavy mb-4 flex flex-col justify-between gap-3 pt-3 sm:flex-row sm:items-end">
          <div>
            <h2 id="dir-h" className="text-[1.5rem]">
              Channel directory
            </h2>
            {directory && (
              <p className="kicker mt-1">
                {categoryCount} categories, {directory.length} channels
              </p>
            )}
          </div>
          <label className="relative block w-full sm:max-w-xs">
            <span className="sr-only">Search directory</span>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <input
              id="directory-search"
              aria-label="Search channel directory"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Channel or category"
              type="search"
              className="field pl-9"
            />
          </label>
        </div>
        {directoryError ? (
          <Notice>The primary and backup channel directories could not be loaded.</Notice>
        ) : directoryLoading ? (
          <div className="tile p-5 text-[14px] text-muted-foreground">
            Loading {sourceLabel.toLowerCase()} channel directory…
          </div>
        ) : (
          <>
            <p className="kicker mb-3">
              {sourceLabel} · {directory.length} channels
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {channels.slice(0, 180).map((channel) => (
                <ChannelCard
                  key={channel.slug}
                  slug={channel.slug}
                  name={channel.name}
                  group={channel.group}
                  logo={channel.logo}
                  href={{ to: "/watch/live/$slug", params: { slug: channel.slug } }}
                  category={categoryFor(channel.group, channel.name)}
                />
              ))}
            </div>
            {channels.length > 180 && (
              <p className="kicker mt-3 text-center">
                Showing 180 of {channels.length}. Narrow the search to see more.
              </p>
            )}
            {channels.length === 0 && (
              <div className="tile p-8 text-center text-[14px] text-muted-foreground">
                No channel matches your search.
              </div>
            )}
          </>
        )}
      </section>
    </PageShell>
  );
}
