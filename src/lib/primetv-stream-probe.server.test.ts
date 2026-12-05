import assert from "node:assert/strict";
import { test } from "node:test";
import { probePrimeTvStream } from "./primetv-stream-probe.server.ts";

const resolveUrl = async (url: string) => new URL(url);

test("follows safe redirects and recognizes an HLS response", async () => {
  const visited: URL[] = [];
  const result = await probePrimeTvStream(
    {
      url: "https://media.example/master",
      ua: "PrimeTV test agent",
      referer: "https://app.example/",
    },
    {
      resolveUrl,
      fetcher: async (url, init) => {
        visited.push(new URL(url));
        assert.equal(new Headers(init?.headers).get("range"), "bytes=0-8191");
        assert.equal(new Headers(init?.headers).get("user-agent"), "PrimeTV test agent");
        assert.equal(new Headers(init?.headers).get("referer"), "https://app.example/");
        if (visited.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "/index.m3u8" },
          });
        }
        return new Response("#EXTM3U\n#EXT-X-VERSION:3\n", {
          headers: { "content-type": "text/plain" },
        });
      },
    },
  );

  assert.deepEqual(result, { playable: true });
  assert.deepEqual(visited.map((url) => url.pathname), ["/master", "/index.m3u8"]);
});

test("rejects HTML and protected DASH responses", async () => {
  const html = await probePrimeTvStream(
    { url: "https://media.example/channel" },
    {
      resolveUrl,
      fetcher: async () =>
        new Response("<!doctype html><html></html>", {
          headers: { "content-type": "text/html" },
        }),
    },
  );
  const protectedDash = await probePrimeTvStream(
    { url: "https://media.example/manifest.mpd" },
    {
      resolveUrl,
      fetcher: async () =>
        new Response("<MPD><Period><ContentProtection/></Period></MPD>", {
          headers: { "content-type": "application/dash+xml" },
        }),
    },
  );

  assert.deepEqual(html, {
    playable: false,
    reason: "non-media-response",
    status: 200,
  });
  assert.deepEqual(protectedDash, {
    playable: false,
    reason: "protected-dash",
    status: 200,
  });
});
