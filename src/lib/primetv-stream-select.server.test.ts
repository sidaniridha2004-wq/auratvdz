import assert from "node:assert/strict";
import { test } from "node:test";
import { selectPlayablePrimeTvSource } from "./primetv-stream-select.server.ts";

test("selects the first playable source and records rejected candidates", async () => {
  const targets = [
    { url: "https://media.example/first.m3u8" },
    { url: "https://media.example/second.mpd" },
    { url: "https://media.example/third.m3u8" },
  ];
  const checked: string[] = [];

  const selected = await selectPlayablePrimeTvSource(targets, 0, async (target) => {
    checked.push(target.url);
    return target.url.endsWith("first.m3u8")
      ? { playable: false, reason: "http-error", status: 404 }
      : { playable: true };
  });

  assert.equal(selected.target, targets[1]);
  assert.equal(selected.index, 1);
  assert.equal(selected.count, targets.length);
  assert.deepEqual(selected.failures, [{ index: 0, reason: "http-error", status: 404 }]);
  assert.deepEqual(checked, targets.slice(0, 2).map((target) => target.url));
});

test("starts at the requested source and reports when none remain playable", async () => {
  const targets = [
    { url: "https://media.example/first.m3u8" },
    { url: "https://media.example/second.mpd" },
  ];
  const checked: string[] = [];

  const selected = await selectPlayablePrimeTvSource(targets, 1, async (target) => {
    checked.push(target.url);
    return { playable: false, reason: "non-media-response" };
  });

  assert.equal(selected.target, null);
  assert.equal(selected.count, targets.length);
  assert.deepEqual(checked, [targets[1].url]);
});
