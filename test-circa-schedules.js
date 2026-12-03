#!/usr/bin/env node
// Regression: Circa Million VIII schedules must stay enabled.
// Fails if trigger-picks-circa, check-circa-card-health, regrade-circa, or
// the Saturday 1:00 PM PT generator-saturday-final freeze is missing or
// disabled in netlify.toml / function config.
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const root = __dirname;
const toml = fs.readFileSync(path.join(root, "netlify.toml"), "utf8");
const {
  circaCronSlot,
} = require("./netlify/functions/lib/circa-contest");
const health = require("./netlify/functions/lib/circa-card-health");
const triggerSrc = fs.readFileSync(path.join(root, "netlify/functions/trigger-picks-circa.js"), "utf8");
const healthSrc = fs.readFileSync(path.join(root, "netlify/functions/check-circa-card-health.js"), "utf8");
const genSrc = fs.readFileSync(path.join(root, "netlify/functions/generate-picks-circa-background.js"), "utf8");
const regradeSrc = fs.readFileSync(path.join(root, "netlify/functions/regrade-circa.js"), "utf8");
const etSrc = fs.readFileSync(path.join(root, "netlify/functions/lib/et-schedule.js"), "utf8");

function activeFunctionSchedules(text) {
  const blocks = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const start = raw.match(/^\[functions\."([^"]+)"\]\s*$/);
    if (start) {
      current = start[1];
      if (!blocks[current]) blocks[current] = { live: [], commented: [] };
      continue;
    }
    if (raw.match(/^\s*\[/) ) current = null;
    if (!current) continue;
    const live = raw.match(/^\s*schedule\s*=\s*"([^"]+)"\s*$/);
    const commented = raw.match(/^\s*#\s*schedule\s*=\s*"([^"]+)"/);
    if (live) blocks[current].live.push(live[1]);
    if (commented) blocks[current].commented.push(commented[1]);
  }
  return blocks;
}

function check(name, fn) {
  fn();
  console.log("  ok ", name);
}

const TRIGGER_CRON = "0,15,30,45 17,18,19,20,21 * * 3,4,5,6";
const HEALTH_CRON = "5,20,35,50 17,18,19,20,21 * * 3,4,5,6";
const REGRADE_CRON = "40 * * * *";

console.log("circa schedules enabled");
const sched = activeFunctionSchedules(toml);

check("trigger-picks-circa schedule is live (not commented)", () => {
  const b = sched["trigger-picks-circa"];
  assert.ok(b, "missing [functions.\"trigger-picks-circa\"]");
  assert.deepStrictEqual(b.live, [TRIGGER_CRON], "live trigger cron: " + JSON.stringify(b.live));
  assert.strictEqual(b.commented.length, 0, "trigger schedule must not be commented out");
});

check("check-circa-card-health schedule is live (not commented)", () => {
  const b = sched["check-circa-card-health"];
  assert.ok(b, "missing [functions.\"check-circa-card-health\"]");
  assert.deepStrictEqual(b.live, [HEALTH_CRON], "live health cron: " + JSON.stringify(b.live));
  assert.strictEqual(b.commented.length, 0, "health schedule must not be commented out");
});

check("regrade-circa schedule is live (not commented)", () => {
  const b = sched["regrade-circa"];
  assert.ok(b, "missing [functions.\"regrade-circa\"]");
  assert.deepStrictEqual(b.live, [REGRADE_CRON], "live regrade cron: " + JSON.stringify(b.live));
  assert.strictEqual(b.commented.length, 0, "regrade schedule must not be commented out");
});

check("Saturday 1:00 PM PT freeze is scheduled in both DST modes", () => {
  const b = sched["trigger-picks-circa"];
  const hours = (b.live[0].split(/\s+/)[1] || "").split(",");
  // Sat 1:00 PM PT = 20:00 UTC in PDT and 21:00 UTC in PST.
  assert.ok(hours.includes("20") && hours.includes("21"), "trigger cron hours must include 20 (PDT) and 21 (PST): " + hours.join(","));
  assert.ok(genSrc.includes('via: "generator-saturday-final"'), "generate hook generator-saturday-final missing");
  assert.ok(/body\.slot === ["']final["']/.test(genSrc), "generate hook does not freeze on slot===final");
  assert.strictEqual(circaCronSlot(new Date("2026-09-12T20:00:00Z")), "final", "PDT Saturday 1:00 PM PT");
  assert.strictEqual(circaCronSlot(new Date("2026-12-05T21:00:00Z")), "final", "PST Saturday 1:00 PM PT");
  assert.strictEqual(health.circaHealthCronSlot(new Date("2026-09-12T20:05:00Z")), "final-check");
  assert.strictEqual(health.circaHealthCronSlot(new Date("2026-12-05T21:05:00Z")), "final-check");
});

check("ET guards stay wired so the union cron cannot run the wrong DST hour", () => {
  assert.ok(triggerSrc.includes('rejectUnlessEtSlot("trigger-picks-circa"'), "trigger missing etGuard");
  assert.ok(healthSrc.includes('rejectUnlessEtSlot("check-circa-card-health"'), "health missing etGuard");
  assert.ok(regradeSrc.includes('rejectUnlessEtSlot("regrade-circa"'), "regrade missing etGuard");
  assert.ok(etSrc.includes("'trigger-picks-circa'") && etSrc.includes("'check-circa-card-health'") && etSrc.includes("'regrade-circa'"), "et-schedule missing Circa entries");
});

console.log("\nall circa schedule regression checks passed");
