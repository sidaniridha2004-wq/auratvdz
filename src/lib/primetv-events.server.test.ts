import assert from "node:assert/strict";
import { test } from "node:test";
import { parseYsscoresMatchDetails } from "./primetv-events.server";

test("parses the broadcaster and commentator from YS Scores match details", () => {
  const html = `
    <div class="match-info-item">
      <div class="title">Channel</div>
      <div class="content">
        <a class="channel_info">beIN Sport 1</a>
      </div>
    </div>
    <div class="match-info-item">
      <div class="title">Commentator</div>
      <div class="content"><a>Khalil Al Balushi</a></div>
    </div>
  `;

  assert.deepEqual(parseYsscoresMatchDetails(html), {
    channel: "beIN Sport 1",
    commentator: "Khalil Al Balushi",
  });
});
