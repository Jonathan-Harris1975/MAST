import test from "node:test";
import assert from "node:assert/strict";
import { baseJobs } from "../src/jobs.js";

test("controlled acceptance fallback uses only guarded assessment routes before the London window closes", () => {
  for (const [id, days, endpoint, normal] of [
    ["guest-article-controlled-acceptance", ["monday","wednesday","friday"], "/outreach/guest-article/controlled-assessment", "outreach-weekday-am"],
    ["book-feature-controlled-acceptance", ["tuesday","thursday"], "/outreach/book-feature/controlled-assessment", "book-feature-outreach-assessment"],
  ]) {
    const job = baseJobs.find(x => x.id === id);
    const regular = baseJobs.find(x => x.id === normal);
    const url = new URL(job.targetUrl);
    assert.equal(url.pathname, endpoint);
    assert.equal(url.search, "");
    assert.equal(job.authEnv, "AIMS_API_KEY");
    if (regular.schedule.type === "manual") {
      assert.deepEqual(job.schedule, { type: "manual" });
    } else {
      assert.deepEqual(job.schedule, { type: "weekly", days, time: "09:05", timezone: "Europe/London", catchUpMinutes: 115 });
    }
    if (job.asyncStatus) assert.deepEqual(job.asyncStatus, regular.asyncStatus);
  }
});
