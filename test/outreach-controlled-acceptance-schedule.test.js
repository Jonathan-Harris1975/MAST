import test from "node:test";
import assert from "node:assert/strict";

const guestFlag = "MAST_GUEST_ARTICLE_OUTREACH_ENABLED";
const bookFlag = "MAST_BOOK_FEATURE_ASSESSMENT_ENABLED";
const controlFlag = "MAST_CONTROLLED_OUTREACH_ACCEPTANCE_ENABLED";
const flags = [guestFlag, bookFlag, controlFlag];

test("controlled Outreach assessment does not require enabling normal campaign jobs", async () => {
  const prior = flags.map(key => process.env[key]);
  try {
    let envCase = 0;
    for (const [guest, book, control] of [
      [undefined, undefined, undefined], ["true", undefined, undefined],
      [undefined, "true", undefined], ["true", "true", "true"], [undefined, undefined, "false"],
    ]) {
      [guest, book, control].forEach((value, i) => {
        if (value === undefined) delete process.env[flags[i]];
        else process.env[flags[i]] = value;
      });
      const { baseJobs } = await import("../src/jobs.js?outreach-schedule=" + ++envCase);
      for (const [id, days, endpoint, normal, enabled] of [
        ["guest-article-controlled-acceptance", ["monday","wednesday","friday"], "/outreach/guest-article/controlled-assessment", "outreach-weekday-am", guest],
        ["book-feature-controlled-acceptance", ["tuesday","thursday"], "/outreach/book-feature/controlled-assessment", "book-feature-outreach-assessment", book],
      ]) {
        const job = baseJobs.find(x => x.id === id);
        const regular = baseJobs.find(x => x.id === normal);
        const url = new URL(job.targetUrl);
        assert.equal(url.pathname, endpoint);
        assert.equal(url.search, "");
        assert.equal(job.authEnv, "AIMS_API_KEY");
        assert.equal(regular.schedule.type, enabled === "true" ? "weekly" : "manual");
        assert.deepEqual(job.schedule, control === "false" || enabled === "true" ? { type: "manual" } :
          { type: "weekly", days, time: "09:05", timezone: "Europe/London", catchUpMinutes: 115 });
        if (id === "book-feature-controlled-acceptance") {
          const { terminalResponsePolicy: controlledPolicy, ...controlledPolling } = job.asyncStatus;
          const { terminalResponsePolicy: ordinaryPolicy, ...ordinaryPolling } = regular.asyncStatus;
          assert.deepEqual(controlledPolling, ordinaryPolling);
          assert.notDeepEqual(controlledPolicy, ordinaryPolicy);
        } else {
          assert.deepEqual(job.asyncStatus, regular.asyncStatus);
        }
      }
    }
  } finally {
    flags.forEach((key, i) => {
      if (prior[i] === undefined) delete process.env[key];
      else process.env[key] = prior[i];
    });
  }
});
