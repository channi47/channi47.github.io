import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  calibrateManualCycleOnSync,
  comparePredictedVsLive,
  computeManualState,
  computeWalkAdvice,
  extractSeoulDirMap,
  extractSeoulSignals,
  extractUlsanSignals,
  fmtMMSS,
  getTodSlot,
  isUsableLearnedSnapshot,
  parsePhase,
  parseSeoulSec,
  parseUlsanSec,
  predictFromLearned,
  resolveDirGeometry,
  updateLearnedSnapshot,
} from "../js/signal-engine.js";
import { buildSearchIndex, extractChoseong, searchLocations } from "../js/search-index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIGNAL_DIR = path.resolve(__dirname, "..");

test("parsePhase distinguishes green, yellow clearance, and red accurately", () => {
  assert.equal(parsePhase("protected-Movement-Allowed"), "green");
  assert.equal(parsePhase("permissive-Movement-Allowed"), "green");
  assert.equal(parsePhase("protected-clearance"), "yellow");
  assert.equal(parsePhase("permissive-clearance"), "yellow");
  assert.equal(parsePhase("stop-And-Remain"), "red");
  assert.equal(parsePhase(null), "red");
});

test("Seoul T-Data 10381 deciseconds parsing & sentinel filtering", () => {
  const t0 = 1_800_000_000_000;
  // 333.0 deciseconds = 33.3s -> 33s at t0, 28s after 5s
  assert.equal(parseSeoulSec(333.0, t0, t0), 33);
  assert.equal(parseSeoulSec(333.0, t0, t0 + 5000), 28);
  assert.equal(parseSeoulSec(53.0, t0, t0 + 6000), 0);
  // Sentinel unknown values >= 30000
  assert.equal(parseSeoulSec(36000, t0, t0), null);
  assert.equal(parseSeoulSec(36001, t0, t0), null);
  assert.equal(parseSeoulSec(-1, t0, t0), null);
  assert.equal(parseSeoulSec(null, t0, t0), null);
});

test("Seoul extractSeoulSignals parses ped/st/lt/ut/bus + yellow clearance", () => {
  const t0 = 1_800_000_000_000;
  const mockItem = {
    itstId: "450",
    ntStsgStatNm: "protected-clearance",
    ntStsgRmdrCs: 30.0,
    etPdsgStatNm: "protected-Movement-Allowed",
    etPdsgRmdrCs: 250.0,
    stUtsgStatNm: "stop-And-Remain",
    stUtsgRmdrCs: 36000, // unknown time sentinel
    ntBssgStatNm: "protected-Movement-Allowed",
    ntBssgRmdrCs: 120.0,
  };
  const res = extractSeoulSignals({ item: mockItem, fetchedAt: t0 }, null, t0);
  assert.equal(res.source, "live");
  assert.equal(res.signals.length, 4);

  const st = res.signals.find(s => s.key === "nt_st");
  assert.equal(st.phase, "yellow");
  assert.equal(st.sec, 3);

  const ped = res.signals.find(s => s.key === "et_ped");
  assert.equal(ped.phase, "green");
  assert.equal(ped.sec, 25);

  const ut = res.signals.find(s => s.key === "st_ut");
  assert.equal(ut.phase, "red");
  assert.equal(ut.sec, null); // filtered out 36000 dummy

  const bus = res.signals.find(s => s.key === "nt_bus");
  assert.equal(bus.phase, "green");
  assert.equal(bus.sec, 12);
});

test("Ulsan 15157604 millisecond parsing & dummy filtering (255000, 36001, static 36000 vs active countdown)", () => {
  const t0 = 1_800_000_000_000;
  assert.equal(parseUlsanSec("58000", t0, t0), 58);
  assert.equal(parseUlsanSec("58000", t0, t0 + 10000), 48);
  assert.equal(parseUlsanSec("255000", t0, t0), null);
  assert.equal(parseUlsanSec("36001", t0, t0), null);
  // Static 36000 without countdown history -> dummy null
  assert.equal(parseUlsanSec("36000", t0, t0), null);
  assert.equal(parseUlsanSec("36000", t0, t0, "36000"), null);
  // Genuine countdown from 56000 -> 36000 -> preserved as 36s!
  assert.equal(parseUlsanSec("36000", t0, t0, "56000"), 36);

  const ext = extractUlsanSignals(
    {
      ntStsgSttsNm: "protected-clearance",
      ntStsgRmndCs: "3000",
      etLtsgSttsNm: "stop-And-Remain",
      etLtsgRmndCs: "36000",
    },
    { etLtsgRmndCs: "36000" },
    t0,
    null,
    t0
  );
  assert.equal(ext.signals.find(s => s.key === "nt_st").phase, "yellow");
  assert.equal(ext.signals.find(s => s.key === "nt_st").sec, 3);
  assert.equal(ext.signals.find(s => s.key === "et_lt").sec, null);
});

test("Cycle learning (EMA + yellow protection) and learned prediction fallback", () => {
  // Use a daytime timestamp (12:00 local)
  const base = new Date(2027, 0, 1, 12, 0, 0).getTime();
  const slot = getTodSlot(base);
  assert.equal(slot, "day");

  // 1) Initial observation: red with 6s remaining (no full cycle yet, but countdown is active!)
  let { snapshot } = updateLearnedSnapshot(null, { et_ped: { phase: "red", sec: 6 } }, base, slot);
  assert.equal(isUsableLearnedSnapshot(snapshot, base + 2_000), true); // 4s left -> 0 API calls!
  assert.equal(isUsableLearnedSnapshot(snapshot, base + 8_000), false); // expired -> needs 1 fetch to learn!
  // 2) 10s later (4s into green): green has 26s remaining -> true green = 26 + (10 - 6) = 30s
  ({ snapshot } = updateLearnedSnapshot(snapshot, { et_ped: { phase: "green", sec: 26 } }, base + 10_000, slot));
  assert.equal(snapshot.dirs.et_ped.greenSec, 30);

  // 3) Advance to green with 4s remaining
  ({ snapshot } = updateLearnedSnapshot(snapshot, { et_ped: { phase: "green", sec: 4 } }, base + 32_000, slot));
  // 4) Short yellow clearance shouldn't overwrite redSec
  const yellowRes = updateLearnedSnapshot(snapshot, { et_ped: { phase: "yellow", sec: 2 } }, base + 37_000, slot);
  assert.equal(yellowRes.snapshot.dirs.et_ped.redSec, null);

  // 5) Direct transition green(4s) -> red(82s) 12s later -> true red = 82 + (12 - 4) = 90s
  ({ snapshot } = updateLearnedSnapshot(snapshot, { et_ped: { phase: "red", sec: 82 } }, base + 44_000, slot));
  assert.equal(snapshot.dirs.et_ped.redSec, 90);
  assert.equal(isUsableLearnedSnapshot(snapshot, base + 50_000), true);

  // 6) Verify predictFromLearned seamlessly cycles after 82s (into 30s green)
  const pRed = predictFromLearned(snapshot.dirs.et_ped, base + 44_000 + 20_000);
  assert.equal(pRed.phase, "red");
  assert.equal(pRed.sec, 62);

  const pGreen = predictFromLearned(snapshot.dirs.et_ped, base + 44_000 + 92_000);
  assert.equal(pGreen.phase, "green");
  assert.equal(pGreen.sec, 20);

  // 7) Verify extractSeoulSignals uses learned snapshot with 0 live API calls!
  const ext = extractSeoulSignals(null, snapshot, base + 44_000 + 92_000);
  assert.equal(ext.source, "learned");
  assert.equal(ext.hasData, true);
  assert.equal(ext.signals[0].phase, "green");
  assert.equal(ext.signals[0].sec, 20);
});

test("computeManualState & fmtMMSS for Anyang community crosswalks", () => {
  const t0 = new Date(2027, 0, 1, 14, 0, 0).getTime();
  const st = computeManualState(
    {
      baseCfg: { red: 80, green: 30, measured: true },
      baseAnchor: { phase: "red", ts: t0 },
      slotRec: null,
    },
    t0 + 90_000
  );
  assert.equal(st.phase, "green");
  assert.equal(Math.round(st.remaining), 20);
  assert.equal(st.slotMatch, true);
  assert.equal(fmtMMSS(st.remaining), "0:20");
  assert.equal(fmtMMSS(75), "1:15");
});

test("computeWalkAdvice evaluates pedestrian reachability accurately", () => {
  // 36m away -> ~30s normal walk, ~22s brisk walk
  assert.equal(computeWalkAdvice(36, "green", 40).tone, "go");
  assert.equal(computeWalkAdvice(36, "green", 26).tone, "hurry");
  assert.equal(computeWalkAdvice(36, "green", 10).tone, "wait");
  assert.equal(computeWalkAdvice(36, "yellow", 3).tone, "wait");
  assert.equal(computeWalkAdvice(36, "red", 30).tone, "go"); // arrive right as green starts
  assert.equal(computeWalkAdvice(36, "red", 60).tone, "wait");
  assert.equal(computeWalkAdvice(800, "green", 30), null); // > 600m hidden
});

test("Nationwide choseong search index & cleaned JSON dataset integrity", () => {
  const seoul = JSON.parse(fs.readFileSync(path.join(SIGNAL_DIR, "seoul_intersections.json"), "utf8"));
  const ulsan = JSON.parse(fs.readFileSync(path.join(SIGNAL_DIR, "ulsan_intersections.json"), "utf8"));
  const anyang = JSON.parse(fs.readFileSync(path.join(SIGNAL_DIR, "crosswalks.json"), "utf8"));

  assert.equal(seoul.length, 2758);
  assert.equal(ulsan.length, 402);
  assert.equal(anyang.length, 367);

  // Verify every `ref` alias resolves cleanly and no canonical intra-intersection exact duplicates remain
  for (const [label, dataset] of [["seoul", seoul], ["ulsan", ulsan]]) {
    for (const ix of dataset) {
      const seenPts = new Set();
      for (const [dk, raw] of Object.entries(ix.dirs || {})) {
        const geom = resolveDirGeometry(ix, dk);
        assert.ok(geom && geom.p1 && geom.p2, `${label} ix=${ix.id || ix.crsrdId} dir=${dk} must resolve`);
        if (!raw.ref) {
          const sigA = `${geom.p1[0]},${geom.p1[1]}|${geom.p2[0]},${geom.p2[1]}`;
          const sigB = `${geom.p2[0]},${geom.p2[1]}|${geom.p1[0]},${geom.p1[1]}`;
          assert.equal(seenPts.has(sigA) || seenPts.has(sigB), false, `Duplicate canonical dir in ${label} ${ix.id || ix.crsrdId}`);
          seenPts.add(sigA);
        }
      }
    }
  }

  // Test Korean choseong & substring search across all 3,527 items
  assert.equal(extractChoseong("박미삼거리"), "ㅂㅁㅅㄱㄹ");
  const idx = buildSearchIndex({ seoul, ulsan, anyang });
  assert.equal(idx.length, 2758 + 402 + 367);

  const tStart = performance.now();
  const rSeoul = searchLocations(idx, "ㅂㅁㅅㄱㄹ");
  const elapsed = performance.now() - tStart;
  assert.ok(elapsed < 50, `Search should be fast (<50ms), took ${elapsed.toFixed(1)}ms`);
  assert.ok(rSeoul.some(r => r.region === "seoul" && r.name.includes("박미삼거리")));

  const rUlsan = searchLocations(idx, "ㄱㅇㅌ");
  assert.ok(rUlsan.some(r => r.region === "ulsan" && r.name.includes("공업탑")));

  // Pedestrian mode search should NOT include car-only Ulsan intersections
  const rUlsanPed = searchLocations(idx, "ㄱㅇㅌ", null, 25, "ped");
  assert.equal(rUlsanPed.some(r => r.region === "ulsan"), false);

  const rAnyang = searchLocations(idx, "한가람");
  assert.ok(rAnyang.some(r => r.region === "anyang" && r.name.includes("한가람")));
});

test("calibrateManualCycleOnSync auto-corrects +1s and -1s cycle drift after multiple cycles", () => {
  // Choose a timestamp well inside a single TOD slot (10:00 KST)
  const baseTs = new Date("2027-01-01T10:00:00+09:00").getTime();

  // Case 1: Stored total is 119s (89s red + 30s green), actual is 120s.
  // After 10 cycles (1200s), user taps "just turned red". Expected drift = +10s -> deltaTotal = +1s.
  const calPlus = calibrateManualCycleOnSync(
    {
      baseCfg: { red: 89, green: 30, measured: true },
      baseAnchor: { phase: "red", ts: baseTs },
      slotRec: null,
    },
    "red",
    baseTs + 1200 * 1000
  );
  assert.ok(calPlus);
  assert.equal(calPlus.deltaTotal, 1);
  assert.equal(calPlus.red, 90);
  assert.equal(calPlus.green, 30);

  // Case 2: Stored total is 121s (91s red + 30s green), actual is 120s.
  // After 10 cycles (1200s), user taps "just turned red". Expected drift = -10s -> deltaTotal = -1s.
  const calMinus = calibrateManualCycleOnSync(
    {
      baseCfg: { red: 91, green: 30, measured: true },
      baseAnchor: { phase: "red", ts: baseTs },
      slotRec: null,
    },
    "red",
    baseTs + 1200 * 1000
  );
  assert.ok(calMinus);
  assert.equal(calMinus.deltaTotal, -1);
  assert.equal(calMinus.red, 90);
  assert.equal(calMinus.green, 30);

  // Case 3: Too recent (under 2 cycles) -> should not alter cycle length
  const tooSoon = calibrateManualCycleOnSync(
    {
      baseCfg: { red: 89, green: 30, measured: true },
      baseAnchor: { phase: "red", ts: baseTs },
      slotRec: null,
    },
    "red",
    baseTs + 120 * 1000
  );
  assert.equal(tooSoon, null);
});

test("comparePredictedVsLive scores exact match as passed and >=3s error as drifted", () => {
  const t0 = new Date("2027-01-02T11:00:00+09:00").getTime();
  const slot = getTodSlot(t0);
  const learnedRec = {
    slot,
    at: t0,
    dirs: {
      nt_ped: { phase: "green", remSec: 30, at: t0, greenSec: 30, redSec: 90 },
    },
  };

  // 10s later -> predicted green 20s (200 deciseconds)
  const t1 = t0 + 10 * 1000;
  const liveOk = { ntPdsgStatNm: "protected-Movement-Allowed", ntPdsgRmdrCs: 200 };
  const cmpOk = comparePredictedVsLive(learnedRec, liveOk, t1);
  assert.equal(cmpOk.status, "passed");
  assert.equal(cmpOk.avgDiffSec, 0);

  // If live reports 15s (150 deciseconds), diff is 5s -> drifted
  const liveDrift = { ntPdsgStatNm: "protected-Movement-Allowed", ntPdsgRmdrCs: 150 };
  const cmpDrift = comparePredictedVsLive(learnedRec, liveDrift, t1);
  assert.equal(cmpDrift.status, "drifted");
  assert.equal(cmpDrift.maxDiffSec, 5);

  const dirMap = extractSeoulDirMap(liveOk, t1);
  assert.deepEqual(dirMap.nt_ped, { phase: "green", sec: 20 });
});
