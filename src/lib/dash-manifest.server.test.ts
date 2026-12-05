import assert from "node:assert/strict";
import { test } from "node:test";
import { DOMParser } from "@xmldom/xmldom";
import {
  expandDashTemplate,
  ProtectedDashManifestError,
  rewriteDashManifest,
  UnsupportedDashManifestError,
} from "./dash-manifest.server.ts";

test("rewrites clear DASH templates through the signed proxy", async () => {
  const signedTargets: string[] = [];
  const manifest = `
    <MPD>
      <Period>
        <BaseURL>https://media.example/live/</BaseURL>
        <AdaptationSet>
          <Representation id="video-main">
            <SegmentTemplate
              initialization="init-$RepresentationID$.mp4"
              media="chunk-$RepresentationID$-$Number$.m4s" />
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>
  `;

  const rewritten = await rewriteDashManifest(
    manifest,
    new URL("https://media.example/manifest.mpd"),
    { url: "https://media.example/manifest.mpd", ua: "test-agent" },
    async (target) => {
      signedTargets.push(target.url);
      assert.equal(target.ua, "test-agent");
      return `/api/public/stream?source=${encodeURIComponent(target.url)}`;
    },
  );
  const document = new DOMParser().parseFromString(rewritten, "application/xml");
  const template = document.getElementsByTagName("SegmentTemplate")[0];

  assert.ok(template);
  assert.equal(document.getElementsByTagName("BaseURL").length, 0);
  assert.match(template.getAttribute("media") ?? "", /dash_RepresentationID=\$RepresentationID\$/);
  assert.match(template.getAttribute("media") ?? "", /dash_Number=\$Number\$/);
  assert.deepEqual(
    new Set(signedTargets),
    new Set([
      "https://media.example/live/init-$RepresentationID$.mp4",
      "https://media.example/live/chunk-$RepresentationID$-$Number$.m4s",
    ]),
  );
});

test("rejects DASH manifests with ContentProtection", async () => {
  await assert.rejects(
    rewriteDashManifest(
      "<MPD><Period><ContentProtection schemeIdUri='urn:mpeg:dash:mp4protection:2011'/></Period></MPD>",
      new URL("https://media.example/manifest.mpd"),
      { url: "https://media.example/manifest.mpd" },
      async () => "/proxy",
    ),
    ProtectedDashManifestError,
  );
});

test("rejects unsupported DASH template variables", async () => {
  await assert.rejects(
    rewriteDashManifest(
      "<MPD><Period><SegmentTemplate media='chunk-$CustomValue$.m4s'/></Period></MPD>",
      new URL("https://media.example/manifest.mpd"),
      { url: "https://media.example/manifest.mpd" },
      async () => "/proxy",
    ),
    UnsupportedDashManifestError,
  );
});

test("expands signed DASH templates using validated representation and segment values", () => {
  const target = {
    url: "https://media.example/chunk-$RepresentationID$-$Number$.m4s",
    ua: "test-agent",
  };
  const expanded = expandDashTemplate(
    target,
    new URLSearchParams("dash_RepresentationID=video-main&dash_Number=42"),
  );

  assert.deepEqual(expanded, {
    url: "https://media.example/chunk-video-main-42.m4s",
    ua: "test-agent",
  });
  assert.equal(
    expandDashTemplate(
      target,
      new URLSearchParams("dash_RepresentationID=bad%2Fvalue&dash_Number=42"),
    ),
    null,
  );
  assert.equal(
    expandDashTemplate(
      { url: "https://media.example/chunk-$Number%05d$.m4s" },
      new URLSearchParams("dash_Number=42"),
    )?.url,
    "https://media.example/chunk-00042.m4s",
  );
});
