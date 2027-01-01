import {
  DATA_URLS,
  DIRS,
  SEOUL_COOLDOWN_MS,
  SIGNAL_RELAY,
  ULSAN_POLL_MS,
} from "../config.js";
import {
  extractSeoulSignals,
  hasFullLearnedCycle,
  isUsableLearnedSnapshot,
  parsePhase,
  parseSeoulSec,
  parseUlsanSec,
} from "../signal-engine.js";
import { store } from "../state.js";
import {
  loadCustomCrosswalks,
  loadLearnedSnapshot,
  preloadAllLearnedSeoul,
  saveLearnedSnapshot,
} from "./firebase.js";

const inFlight = {
  anyang: null,
  seoulMap: null,
  ulsanMap: null,
  seoulLive: new Map(),
};

let ulsanPollTimer = null;
const seoulAutoRetryAt = {};
let seoulRateLimitedUntil = 0;
const seoulErrors = {};

export function getSeoulError(id) {
  return seoulErrors[String(id)] || null;
}

// ===== Static Intersection / Crosswalk Datasets =====

export function loadAnyangData() {
  if (store.baseCrosswalks.length) return Promise.resolve(store.allCrosswalks);
  if (inFlight.anyang) return inFlight.anyang;
  inFlight.anyang = fetch(DATA_URLS.anyang)
    .then(r => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    })
    .then(data => {
      store.baseCrosswalks = Array.isArray(data) ? data : [];
      store.allCrosswalks = store.baseCrosswalks.concat(loadCustomCrosswalks());
      store.emit("datasets:updated");
      return store.allCrosswalks;
    })
    .finally(() => { inFlight.anyang = null; });
  return inFlight.anyang;
}

export function loadSeoulMapOnce() {
  if (store.seoulMap.length) return Promise.resolve(store.seoulMap);
  if (inFlight.seoulMap) return inFlight.seoulMap;
  inFlight.seoulMap = fetch(DATA_URLS.seoul)
    .then(r => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    })
    .then(data => {
      store.seoulMap = Array.isArray(data) ? data : [];
      store.emit("datasets:updated");
      return store.seoulMap;
    })
    .finally(() => { inFlight.seoulMap = null; });
  return inFlight.seoulMap;
}

export function loadUlsanMapOnce() {
  if (store.ulsanMap.length) return Promise.resolve(store.ulsanMap);
  if (inFlight.ulsanMap) return inFlight.ulsanMap;
  inFlight.ulsanMap = fetch(DATA_URLS.ulsan)
    .then(r => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    })
    .then(data => {
      store.ulsanMap = Array.isArray(data) ? data : [];
      store.emit("datasets:updated");
      return store.ulsanMap;
    })
    .finally(() => { inFlight.ulsanMap = null; });
  return inFlight.ulsanMap;
}

// ===== Ulsan Real-Time Polling (data.go.kr 15157604 via Worker) =====

export async function pollUlsanLive({ force = false } = {}) {
  if (!force && (!store.activeRegions.ulsan || document.hidden)) return false;
  try {
    const r = await fetch(SIGNAL_RELAY + "/live?stdgCd=3100000000");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    const rawItems = j?.body?.items?.item || [];
    const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
    const next = {};
    let dt = "";
    for (const it of arr) {
      if (it && it.crsrdId) {
        const key = String(it.crsrdId);
        next[key] = it;
        if (it.regDt && it.regDt > dt) dt = it.regDt;
      }
    }
    store.ulsanPrevLive = store.ulsanLive;
    store.ulsanLive = next;
    store.ulsanFetchedAt = Date.now();
    store.ulsanRegDt = dt;

    // Accumulate learned cycles for currently selected Ulsan intersection
    if (store.selected && store.selected.region === "ulsan") {
      const selId = String(store.selected.id);
      const it = next[selId];
      const prevIt = store.ulsanPrevLive[selId];
      if (it) {
        const dirMap = {};
        for (const d of DIRS) {
          for (const [suf, dk] of [["Stsg", "st"], ["Ltsg", "lt"], ["Pdsg", "ped"]]) {
            const st = it[d.k + suf + "SttsNm"];
            const ms = it[d.k + suf + "RmndCs"];
            const prevMs = prevIt ? prevIt[d.k + suf + "RmndCs"] : undefined;
            if (st) {
              const sec = parseUlsanSec(ms, store.ulsanFetchedAt, store.ulsanFetchedAt, prevMs);
              if (sec !== null) {
                dirMap[d.k + "_" + dk] = { phase: parsePhase(st), sec };
              }
            }
          }
        }
        if (Object.keys(dirMap).length) saveLearnedSnapshot("ulsan", selId, dirMap);
      }
    }

    store.emit("ulsan:updated");
    return true;
  } catch {
    return false;
  }
}

export function setUlsanPolling(active) {
  if (active) {
    loadUlsanMapOnce().then(() => pollUlsanLive({ force: true }));
    if (!ulsanPollTimer) {
      ulsanPollTimer = setInterval(() => pollUlsanLive(), ULSAN_POLL_MS);
    }
  } else {
    if (ulsanPollTimer) {
      clearInterval(ulsanPollTimer);
      ulsanPollTimer = null;
    }
  }
}

// ===== Seoul Real-Time Fetch (T-Data 10381 via Worker + Learned Reuse) =====

export async function fetchSeoulLive(id, { force = false } = {}) {
  const sid = String(id || "");
  if (!sid || document.hidden) return null;

  if (!force) {
    const cached = await loadLearnedSnapshot("seoul", sid);
    if (isUsableLearnedSnapshot(cached, Date.now())) {
      // Learned cycle is usable — zero API calls needed!
      store.emit("seoul:updated", { id: sid, fromLearned: true });
      return { fromLearned: true, learned: cached };
    }
  }

  if (Date.now() < seoulRateLimitedUntil) {
    const errRec = { status: 429, at: Date.now(), throttled: true };
    seoulErrors[sid] = errRec;
    store.emit("seoul:error", { id: sid, status: 429, throttled: true });
    return null;
  }

  if (inFlight.seoulLive.has(sid)) return inFlight.seoulLive.get(sid);

  const req = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      delete seoulErrors[sid];
      const r = await fetch(SIGNAL_RELAY + "/seoul?itstId=" + encodeURIComponent(sid), { signal: ctrl.signal });
      if (!r.ok) {
        const errBody = await r.json().catch(() => null);
        const upstreamStatus = errBody?.status || r.status;
        if (upstreamStatus === 429) {
          seoulRateLimitedUntil = Date.now() + 60 * 1000;
        }
        const err = new Error("HTTP " + upstreamStatus);
        err.status = upstreamStatus;
        throw err;
      }
      store.recordSeoulApiCall();
      const arr = await r.json();
      const item = Array.isArray(arr) && arr.length ? arr[0] : null;
      const fetchedAt = Date.now();
      store.seoulLive[sid] = { item, fetchedAt };

      if (item) {
        const dirMap = {};
        const kinds = [
          ["Pdsg", "ped"],
          ["Stsg", "st"],
          ["Ltsg", "lt"],
          ["Utsg", "ut"],
          ["Bssg", "bus"],
        ];
        for (const d of DIRS) {
          for (const [suf, dk] of kinds) {
            const st = item[d.k + suf + "StatNm"];
            const cs = item[d.k + suf + "RmdrCs"];
            if (!st) continue;
            const sec = parseSeoulSec(cs, fetchedAt, fetchedAt);
            if (sec !== null) {
              dirMap[d.k + "_" + dk] = { phase: parsePhase(st), sec };
            }
          }
        }
        if (Object.keys(dirMap).length) saveLearnedSnapshot("seoul", sid, dirMap);
      }

      store.emit("seoul:updated", { id: sid, item });
      return store.seoulLive[sid];
    } catch (err) {
      const status = err?.name === "AbortError" ? 408 : (err?.status || 0);
      seoulErrors[sid] = { status, at: Date.now() };
      store.emit("seoul:error", { id: sid, err, status });
      return null;
    } finally {
      clearTimeout(timer);
      inFlight.seoulLive.delete(sid);
    }
  })();

  inFlight.seoulLive.set(sid, req);
  return req;
}

export async function activateSeoulRegion() {
  const [mapData] = await Promise.all([loadSeoulMapOnce(), preloadAllLearnedSeoul()]);
  return mapData;
}

/**
 * Called every 1s tick to auto-refresh visible Seoul intersections ONLY when:
 * 1) They do NOT yet have a full learned cycle (greenSec + redSec) for the current TOD slot, AND
 * 2) A displayed direction hits 0s (needed to learn the transition boundary once).
 * Once learned, predictFromLearned cycles cleanly for 4h with 0 API calls across all devices.
 */
export function checkSeoulZeroRefresh(visibleIds, now = Date.now()) {
  if (!store.activeRegions.seoul || document.hidden) return;
  if (now < seoulRateLimitedUntil) return;
  let budget = 2;
  const checkSet = new Set(visibleIds);
  if (store.selected && store.selected.region === "seoul") {
    checkSet.add(String(store.selected.id));
  }

  for (const id of checkSet) {
    if (budget <= 0) break;
    const learnedRec = store.learnedMem["seoul:" + id];
    if (hasFullLearnedCycle(learnedRec, now)) continue; // Already learned full cycle -> 0 API calls!

    const rec = store.seoulLive[id];
    const lastAt = rec ? (rec.fetchedAt || 0) : (learnedRec ? (learnedRec.at || 0) : 0);
    if (!rec && !learnedRec) continue;
    if (now - lastAt <= SEOUL_COOLDOWN_MS) continue;
    if (now - (seoulAutoRetryAt[id] || 0) <= SEOUL_COOLDOWN_MS) continue;

    const extracted = extractSeoulSignals(rec, learnedRec, now);
    const relevant = extracted.signals.filter(s => (store.signalMode === "ped" ? s.isPed : !s.isPed));
    const anyZero = relevant.some(s => s.sec !== null && s.sec <= 0);
    if (anyZero) {
      seoulAutoRetryAt[id] = now;
      budget -= 1;
      fetchSeoulLive(id, { force: true });
    }
  }
}
