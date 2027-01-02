import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FB_STATE_BASE, LEARNED_TTL_MS, SIGNAL_RELAY } from "../js/config.js";
import {
  comparePredictedVsLive,
  extractSeoulDirMap,
  getTodSlot,
  hasFullLearnedCycle,
  updateLearnedSnapshot,
} from "../js/signal-engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEOUL_JSON_PATH = path.resolve(__dirname, "../seoul_intersections.json");

const DAILY_RUNNER_LIMIT = 450;
const MAX_CALLS_PER_RUN = Number(process.env.MAX_CALLS_PER_RUN || 35);
const VERIFY_TARGET = 15;

function getKstDateStr(now = Date.now()) {
  const kst = new Date(now + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

async function fbGet(subPath) {
  const r = await fetch(`${FB_STATE_BASE}/${subPath}.json`);
  if (!r.ok) return null;
  return r.json().catch(() => null);
}

async function fbPut(subPath, data) {
  const r = await fetch(`${FB_STATE_BASE}/${subPath}.json`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    console.warn(`[fbPut] ${subPath} -> HTTP ${r.status}: ${txt.slice(0, 140)}`);
  }
  return r.ok;
}

async function fetchSeoulLiveRaw(id) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(`${SIGNAL_RELAY}/seoul?itstId=${encodeURIComponent(id)}`, {
      signal: ctrl.signal,
    });
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      const status = body?.status || r.status;
      return { ok: false, status, item: null };
    }
    const arr = await r.json();
    const item = Array.isArray(arr) && arr.length ? arr[0] : null;
    return { ok: true, status: 200, item };
  } catch (err) {
    return { ok: false, status: err?.name === "AbortError" ? 408 : 0, item: null };
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const now = Date.now();
  const day = getKstDateStr(now);
  const slot = getTodSlot(now);

  const [seoulList, learnedSeoul, verifyItems, quotaRec] = await Promise.all([
    Promise.resolve(JSON.parse(fs.readFileSync(SEOUL_JSON_PATH, "utf8"))),
    fbGet("learned_cycles/seoul").then(d => d || {}),
    fbGet("verify_reports/items").then(d => d || {}),
    fbGet(`auto_learn_quota/${day}`).then(d => d || { used: 0, exhausted: false }),
  ]);

  let dailyUsed = Number(quotaRec.used) || 0;
  let exhausted = !!quotaRec.exhausted;

  if (exhausted || dailyUsed >= DAILY_RUNNER_LIMIT) {
    console.log(`[auto-learn] Skipping run: dailyUsed=${dailyUsed}/${DAILY_RUNNER_LIMIT}, exhausted=${exhausted}`);
    return;
  }

  let budget = Math.min(MAX_CALLS_PER_RUN, DAILY_RUNNER_LIMIT - dailyUsed);
  const metaById = new Map(seoulList.map(ix => [String(ix.id), ix]));

  const fullCandidates = [];
  const partialOrExpiredCandidates = [];
  const unlearnedCandidates = [];

  for (const ix of seoulList) {
    const id = String(ix.id);
    const bySlot = learnedSeoul[id] || {};
    const curRec = bySlot[slot] || null;
    const vRec = verifyItems[id] || null;
    const lastVerifiedAt = vRec?.at || 0;

    if (hasFullLearnedCycle(curRec, now, LEARNED_TTL_MS)) {
      fullCandidates.push({ id, name: ix.name, rec: curRec, lastVerifiedAt });
    } else if (curRec || Object.keys(bySlot).length > 0) {
      partialOrExpiredCandidates.push({ id, name: ix.name, rec: curRec, lastAt: curRec?.at || 0 });
    } else {
      unlearnedCandidates.push({ id, name: ix.name });
    }
  }

  // Prioritize oldest-verified full cycles for accuracy verification
  fullCandidates.sort((a, b) => a.lastVerifiedAt - b.lastVerifiedAt);
  // Prioritize partial/expired cycles with most recent activity so they complete quickly
  partialOrExpiredCandidates.sort((a, b) => b.lastAt - a.lastAt);

  let runCalls = 0;
  let checked = 0;
  let passed = 0;
  let drifted = 0;
  let learnedUpdated = 0;

  async function callAndUpdate(id, prevRec) {
    if (budget <= 0 || exhausted) return null;
    budget--;
    runCalls++;
    dailyUsed++;
    const res = await fetchSeoulLiveRaw(id);
    if (!res.ok) {
      if (res.status === 429) {
        exhausted = true;
        console.warn("[auto-learn] Hit 429 rate/quota limit; stopping cleanly.");
      }
      return null;
    }
    if (!res.item) return null;
    const fetchNow = Date.now();
    const dirMap = extractSeoulDirMap(res.item, fetchNow);
    if (Object.keys(dirMap).length) {
      const { snapshot, changed } = updateLearnedSnapshot(prevRec, dirMap, fetchNow, slot);
      await fbPut(`learned_cycles/seoul/${encodeURIComponent(id)}/${slot}`, snapshot);
      if (changed) learnedUpdated++;
      return { item: res.item, dirMap, snapshot, fetchNow };
    }
    return { item: res.item, dirMap: {}, snapshot: prevRec, fetchNow };
  }

  // Phase A: Verify already-learned intersections (predict vs live)
  for (const cand of fullCandidates.slice(0, VERIFY_TARGET)) {
    if (budget <= 0 || exhausted) break;
    const beforeRec = cand.rec;
    const res = await callAndUpdate(cand.id, beforeRec);
    if (!res || !res.item) continue;

    const cmp = comparePredictedVsLive(beforeRec, res.item, res.fetchNow);
    if (cmp.compared > 0) {
      checked++;
      if (cmp.status === "passed") passed++;
      else if (cmp.status === "drifted") drifted++;

      await fbPut(`verify_reports/items/${encodeURIComponent(cand.id)}`, {
        id: cand.id,
        name: cand.name || cand.id,
        region: "seoul",
        slot,
        at: res.fetchNow,
        source: "auto",
        status: cmp.status,
        compared: cmp.compared,
        colorMatches: cmp.colorMatches,
        passedCount: cmp.passedCount,
        avgDiffSec: cmp.avgDiffSec,
        maxDiffSec: cmp.maxDiffSec,
        samples: cmp.samples,
      });
    }
    await sleep(350);
  }

  // Phase B: Continue learning partial/expired & unlearned intersections
  const learnQueue = [
    ...partialOrExpiredCandidates,
    ...unlearnedCandidates.slice(0, 15),
  ];

  for (const cand of learnQueue) {
    if (budget <= 0 || exhausted) break;
    const first = await callAndUpdate(cand.id, cand.rec);
    if (!first) continue;

    // If not yet full cycle and a direction is about to switch within 3..16s, wait once to capture boundary!
    const hasFullNow = hasFullLearnedCycle(first.snapshot, first.fetchNow, LEARNED_TTL_MS);
    if (!hasFullNow && budget > 0 && !exhausted) {
      const secs = Object.values(first.dirMap)
        .map(d => d?.sec)
        .filter(s => typeof s === "number" && s >= 3 && s <= 16);
      if (secs.length) {
        const waitSec = Math.min(...secs) + 2;
        await sleep(waitSec * 1000);
        await callAndUpdate(cand.id, first.snapshot);
      }
    }
    await sleep(350);
  }

  const endNow = Date.now();
  await fbPut(`auto_learn_quota/${day}`, {
    used: dailyUsed,
    exhausted,
    limit: DAILY_RUNNER_LIMIT,
    at: endNow,
  });

  if (checked > 0 || runCalls > 0) {
    await fbPut("verify_reports/latest", {
      at: endNow,
      slot,
      source: "auto",
      checked,
      passed,
      drifted,
      learnedUpdated,
      runCalls,
      dailyUsed,
      dailyLimit: DAILY_RUNNER_LIMIT,
      exhausted,
    });
  }

  console.log(
    `[auto-learn] Done (${day} ${slot}): calls=${runCalls}, daily=${dailyUsed}/${DAILY_RUNNER_LIMIT}, checked=${checked} (passed=${passed}, drifted=${drifted}), learnedUpdated=${learnedUpdated}`
  );
}

main().catch((err) => {
  console.error("[auto-learn] Fatal:", err);
  process.exit(1);
});
