import { DIRS, DIR_BY_KEY, LEARNED_TTL_MS } from "./config.js";

/**
 * Return time-of-day traffic plan slot for a timestamp.
 */
export function getTodSlot(ts = Date.now()) {
  const h = new Date(ts).getHours();
  if (h >= 7 && h < 10) return "morning";
  if (h >= 10 && h < 17) return "day";
  if (h >= 17 && h < 21) return "evening";
  return "night";
}

/**
 * Fast planar distance in meters (accurate within Korea latitudes).
 */
export function distMeters(lat1, lng1, lat2, lng2) {
  const cosLat = Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  const dy = (lat2 - lat1) * 111320;
  const dx = (lng2 - lng1) * 111320 * cosLat;
  return Math.hypot(dx, dy);
}

/**
 * Check whether viewport bounds overlap a region box.
 */
export function boundsOverlap(swLat, swLng, neLat, neLng, box) {
  return swLat <= box.maxLat && neLat >= box.minLat && swLng <= box.maxLng && neLng >= box.minLng;
}

/**
 * Format seconds as M:SS (e.g. 1:05, 0:08).
 */
export function fmtMMSS(sec) {
  if (sec == null || Number.isNaN(sec)) return "--:--";
  const s = Math.max(0, Math.ceil(sec));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

/**
 * Format seconds compactly for map pills (e.g. 24초).
 */
export function fmtSec(sec) {
  if (sec == null || Number.isNaN(sec)) return "●";
  return Math.max(0, Math.round(sec)) + "초";
}

/**
 * Format timestamp as HH:MM (today) or M/D HH:MM.
 */
export function fmtCalTime(ts, now = Date.now()) {
  if (!ts) return "";
  const d = new Date(ts);
  const n = new Date(now);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === n.toDateString()) return hh + ":" + mm;
  return (d.getMonth() + 1) + "/" + d.getDate() + " " + hh + ":" + mm;
}

/**
 * Format elapsed age since timestamp in seconds/minutes for trust transparency.
 */
export function fmtAgeSec(ts, now = Date.now()) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 3) return "방금";
  if (diffSec < 60) return diffSec + "초 전";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return mins + "분 전";
  return Math.floor(mins / 60) + "시간 전";
}

/**
 * Normalize SPaT status string (Seoul StatNm / Ulsan SttsNm) to "green" | "yellow" | "red".
 */
export function parsePhase(statNm) {
  if (!statNm) return "red";
  const s = String(statNm).toLowerCase();
  if (s.includes("clearance") || s.includes("yellow") || s.includes("caution")) return "yellow";
  if (s.includes("allowed") || s.includes("green")) return "green";
  return "red";
}

/**
 * Parse Seoul T-Data 10381 remaining time.
 * Measured unit: deciseconds (1/10 sec). Values >= 30000 (e.g. 36000, 36001) are unknown sentinels.
 */
export function parseSeoulSec(rawCs, fetchedAt, now = Date.now()) {
  if (rawCs == null || rawCs === "") return null;
  const n = Number(rawCs);
  if (Number.isNaN(n) || n < 0 || n >= 30000) return null;
  const baseSec = n / 10;
  const elapsed = Math.max(0, (now - fetchedAt) / 1000);
  return Math.max(0, Math.round(baseSec - elapsed));
}

/**
 * Parse Ulsan data.go.kr 15157604 remaining time.
 * Measured unit: milliseconds (1/1000 sec).
 * Filters out controller error values (>= 250000) and J2735 unknown sentinels (36001, and static 36000).
 * A genuine 36-second countdown passing through 36000 is preserved when prevRawMs was > 36000 and <= 65000.
 */
export function parseUlsanSec(rawMs, fetchedAt, now = Date.now(), prevRawMs = undefined) {
  if (rawMs == null || rawMs === "") return null;
  const n = Number(rawMs);
  if (Number.isNaN(n) || n < 0 || n >= 250000) return null;
  if (n === 36001) return null;
  if (n === 36000) {
    const prev = prevRawMs != null && prevRawMs !== "" ? Number(prevRawMs) : NaN;
    const clearlyCountingDown = !Number.isNaN(prev) && prev > 36000 && prev <= 65000;
    if (!clearlyCountingDown) return null;
  }
  const elapsedMs = Math.max(0, now - fetchedAt);
  return Math.max(0, Math.round((n - elapsedMs) / 1000));
}

/**
 * Predict current phase & remaining seconds from a learned cycle entry.
 */
export function predictFromLearned(entry, now = Date.now()) {
  if (!entry || entry.remSec == null || !entry.at) return null;
  const elapsed = Math.max(0, (now - entry.at) / 1000);
  const basePhase = entry.phase === "green" ? "green" : "red";

  if (entry.greenSec >= 5 && entry.redSec >= 5) {
    const cycle = entry.greenSec + entry.redSec;
    const rem = entry.remSec - elapsed;
    if (rem >= 0) {
      return {
        phase: entry.phase,
        sec: Math.round(rem),
        learned: true,
        fullCycle: true,
        greenSec: entry.greenSec,
        redSec: entry.redSec,
      };
    }
    const mod = ((-rem) % cycle);
    const opp = basePhase === "green" ? "red" : "green";
    const oppLen = opp === "green" ? entry.greenSec : entry.redSec;
    if (mod < oppLen) {
      return {
        phase: opp,
        sec: Math.round(oppLen - mod),
        learned: true,
        fullCycle: true,
        greenSec: entry.greenSec,
        redSec: entry.redSec,
      };
    }
    return {
      phase: basePhase,
      sec: Math.round(cycle - mod),
      learned: true,
      fullCycle: true,
      greenSec: entry.greenSec,
      redSec: entry.redSec,
    };
  }

  if (elapsed <= entry.remSec) {
    return {
      phase: entry.phase,
      sec: Math.round(entry.remSec - elapsed),
      learned: true,
      fullCycle: false,
      greenSec: entry.greenSec || null,
      redSec: entry.redSec || null,
    };
  }
  return null;
}

/**
 * Pure transition-boundary cycle learner with EMA smoothing (0.6 old + 0.4 new).
 * Ignores short yellow clearance phases when updating greenSec/redSec so clearance doesn't corrupt cycle length.
 */
export function updateLearnedSnapshot(prevSnapshot, dirMap, now = Date.now(), slot = getTodSlot(now)) {
  const prevDirs = prevSnapshot && prevSnapshot.slot === slot && prevSnapshot.dirs ? prevSnapshot.dirs : {};
  const nextDirs = { ...prevDirs };
  let changed = false;

  for (const [dk, info] of Object.entries(dirMap)) {
    if (!info || info.sec == null) continue;
    const p = prevDirs[dk] || {};
    const entry = {
      phase: info.phase,
      remSec: info.sec,
      at: now,
      greenSec: p.greenSec || null,
      redSec: p.redSec || null,
    };

    const isBinaryPhase = info.phase === "green" || info.phase === "red";
    const prevWasBinary = p.phase === "green" || p.phase === "red";
    if (isBinaryPhase && prevWasBinary && p.phase !== info.phase && p.remSec != null) {
      const elapsed = (now - (p.at || now)) / 1000;
      const spentInNew = Math.max(0, elapsed - p.remSec);
      if (p.remSec <= 10 && elapsed > 0.5 && elapsed <= p.remSec + 25 && spentInNew <= 25) {
        const trueLen = Math.round(info.sec + spentInNew);
        if (trueLen >= 5 && trueLen <= 240) {
          const field = info.phase === "green" ? "greenSec" : "redSec";
          const oldVal = entry[field];
          if (oldVal && Math.abs(oldVal - trueLen) <= 15) {
            entry[field] = Math.round(oldVal * 0.6 + trueLen * 0.4);
            changed = true;
          } else if (!oldVal || spentInNew <= 12) {
            entry[field] = trueLen;
            changed = true;
          }
        }
      }
    }

    nextDirs[dk] = entry;
    if (!p.at || (now - p.at) > 15 * 1000) changed = true;
  }

  return {
    snapshot: { slot, at: now, dirs: nextDirs },
    changed,
  };
}

/**
 * Check if a learned snapshot has at least one direction with a complete green+red cycle within TTL.
 */
export function hasFullLearnedCycle(rec, now = Date.now(), ttlMs = LEARNED_TTL_MS) {
  if (!rec || !rec.dirs || !rec.at) return false;
  if (rec.slot !== getTodSlot(now)) return false;
  if ((now - rec.at) >= ttlMs) return false;
  return Object.values(rec.dirs).some(d => d && d.greenSec >= 5 && d.redSec >= 5);
}

/**
 * Check if a learned snapshot can serve live countdowns right now with 0 API calls:
 * - Either a full cycle (greenSec + redSec) learned within the 4h TOD slot TTL, OR
 * - A recently fetched snapshot whose remaining countdown hasn't reached 0 yet.
 */
export function isUsableLearnedSnapshot(rec, now = Date.now(), ttlMs = LEARNED_TTL_MS) {
  if (!rec || !rec.dirs || !rec.at) return false;
  if (rec.slot !== getTodSlot(now)) return false;
  if ((now - rec.at) >= ttlMs) return false;
  return Object.values(rec.dirs).some(d => {
    if (!d) return false;
    if (d.greenSec >= 5 && d.redSec >= 5) return true;
    if (d.remSec != null && d.at) {
      const rem = d.remSec - (now - d.at) / 1000;
      return rem > 1;
    }
    return false;
  });
}

const SEOUL_KINDS = [
  { suf: "Pdsg", kind: "ped", label: "보행", isPed: true },
  { suf: "Stsg", kind: "st", label: "직진", isPed: false },
  { suf: "Ltsg", kind: "lt", label: "좌회전", isPed: false },
  { suf: "Utsg", kind: "ut", label: "유턴", isPed: false },
  { suf: "Bssg", kind: "bus", label: "버스", isPed: false },
];

const ULSAN_KINDS = [
  { suf: "Pdsg", kind: "ped", label: "보행", isPed: true },
  { suf: "Stsg", kind: "st", label: "직진", isPed: false },
  { suf: "Ltsg", kind: "lt", label: "좌회전", isPed: false },
];

const KIND_META = {
  ped: { label: "보행", isPed: true },
  st: { label: "직진", isPed: false },
  lt: { label: "좌회전", isPed: false },
  ut: { label: "유턴", isPed: false },
  bus: { label: "버스", isPed: false },
};

/**
 * Extract normalized signals for a Seoul intersection, seamlessly falling back to learned cycle predictions.
 */
export function extractSeoulSignals(liveRec, learnedRec, now = Date.now()) {
  const out = [];
  if (liveRec && liveRec.item) {
    const item = liveRec.item;
    for (const d of DIRS) {
      for (const spec of SEOUL_KINDS) {
        const st = item[d.k + spec.suf + "StatNm"];
        if (!st) continue;
        const cs = item[d.k + spec.suf + "RmdrCs"];
        const sec = parseSeoulSec(cs, liveRec.fetchedAt, now);
        const phase = parsePhase(st);
        const learnedDir = learnedRec && learnedRec.dirs ? learnedRec.dirs[d.k + "_" + spec.kind] : null;
        out.push({
          key: d.k + "_" + spec.kind,
          dirKey: d.k,
          dir: d,
          kind: spec.kind,
          label: spec.label,
          isPed: spec.isPed,
          phase,
          sec,
          source: "live",
          greenSec: learnedDir ? learnedDir.greenSec : null,
          redSec: learnedDir ? learnedDir.redSec : null,
        });
      }
    }
    return {
      signals: out,
      source: "live",
      updatedAt: liveRec.fetchedAt,
      hasData: out.length > 0,
    };
  }

  if (learnedRec && learnedRec.dirs && learnedRec.slot === getTodSlot(now) && (now - learnedRec.at) < LEARNED_TTL_MS) {
    for (const d of DIRS) {
      for (const kind of ["ped", "st", "lt", "ut", "bus"]) {
        const entry = learnedRec.dirs[d.k + "_" + kind];
        if (!entry) continue;
        const pred = predictFromLearned(entry, now);
        if (!pred) continue;
        const meta = KIND_META[kind];
        out.push({
          key: d.k + "_" + kind,
          dirKey: d.k,
          dir: d,
          kind,
          label: meta.label,
          isPed: meta.isPed,
          phase: pred.phase,
          sec: pred.sec,
          source: "learned",
          fullCycle: pred.fullCycle,
          greenSec: pred.greenSec,
          redSec: pred.redSec,
        });
      }
    }
    if (out.length > 0) {
      return {
        signals: out,
        source: "learned",
        updatedAt: learnedRec.at,
        hasData: true,
      };
    }
  }

  return { signals: [], source: "none", updatedAt: 0, hasData: false };
}

/**
 * Extract normalized signals for an Ulsan intersection with dummy filtering & yellow clearance support.
 */
export function extractUlsanSignals(item, prevItem, fetchedAt, learnedRec, now = Date.now()) {
  const out = [];
  if (item) {
    for (const d of DIRS) {
      for (const spec of ULSAN_KINDS) {
        const st = item[d.k + spec.suf + "SttsNm"];
        if (!st) continue;
        const rawMs = item[d.k + spec.suf + "RmndCs"];
        const prevRawMs = prevItem ? prevItem[d.k + spec.suf + "RmndCs"] : undefined;
        const sec = parseUlsanSec(rawMs, fetchedAt, now, prevRawMs);
        const phase = parsePhase(st);
        const learnedDir = learnedRec && learnedRec.dirs ? learnedRec.dirs[d.k + "_" + spec.kind] : null;
        out.push({
          key: d.k + "_" + spec.kind,
          dirKey: d.k,
          dir: d,
          kind: spec.kind,
          label: spec.label,
          isPed: spec.isPed,
          phase,
          sec,
          source: "live",
          greenSec: learnedDir ? learnedDir.greenSec : null,
          redSec: learnedDir ? learnedDir.redSec : null,
        });
      }
    }
    return {
      signals: out,
      source: "live",
      updatedAt: fetchedAt,
      hasData: out.length > 0,
    };
  }

  if (learnedRec && learnedRec.dirs && learnedRec.slot === getTodSlot(now) && (now - learnedRec.at) < LEARNED_TTL_MS) {
    for (const d of DIRS) {
      for (const kind of ["ped", "st", "lt"]) {
        const entry = learnedRec.dirs[d.k + "_" + kind];
        if (!entry) continue;
        const pred = predictFromLearned(entry, now);
        if (!pred) continue;
        const meta = KIND_META[kind];
        out.push({
          key: d.k + "_" + kind,
          dirKey: d.k,
          dir: d,
          kind,
          label: meta.label,
          isPed: meta.isPed,
          phase: pred.phase,
          sec: pred.sec,
          source: "learned",
          fullCycle: pred.fullCycle,
          greenSec: pred.greenSec,
          redSec: pred.redSec,
        });
      }
    }
    if (out.length > 0) {
      return {
        signals: out,
        source: "learned",
        updatedAt: learnedRec.at,
        hasData: true,
      };
    }
  }

  return { signals: [], source: "none", updatedAt: 0, hasData: false };
}

/**
 * Pure state calculator for Anyang / community manually calibrated crosswalks.
 */
export function computeManualState({ baseCfg, baseAnchor, slotRec }, now = Date.now()) {
  const curSlot = getTodSlot(now);
  const cfg = (slotRec && slotRec.red >= 10 && slotRec.green >= 5)
    ? { red: slotRec.red, green: slotRec.green, measured: !!slotRec.measured }
    : (baseCfg && baseCfg.red >= 10 && baseCfg.green >= 5 ? baseCfg : { red: null, green: null, measured: false });

  const hasSlotAnchor = !!(slotRec && typeof slotRec.ts === "number" && slotRec.phase);
  const anchor = hasSlotAnchor ? { phase: slotRec.phase, ts: slotRec.ts } : (baseAnchor || null);
  const anchorSlot = anchor ? getTodSlot(anchor.ts) : null;
  const slotMatch = !!anchor && anchorSlot === curSlot;
  const hasCycle = !!(cfg && cfg.red >= 10 && cfg.green >= 5);
  const base = { cfg, anchor, hasCycle, curSlot, anchorSlot, slotMatch };

  if (!hasCycle) {
    return {
      ...base,
      phase: anchor ? anchor.phase : "unset",
      remaining: null,
      duration: null,
    };
  }
  if (!anchor) {
    return {
      ...base,
      phase: "unset",
      remaining: null,
      duration: null,
    };
  }

  const total = cfg.red + cfg.green;
  const elapsed = Math.max(0, (now - anchor.ts) / 1000) % total;
  if (anchor.phase === "red") {
    return elapsed < cfg.red
      ? { ...base, phase: "red", remaining: cfg.red - elapsed, duration: cfg.red }
      : { ...base, phase: "green", remaining: total - elapsed, duration: cfg.green };
  }
  return elapsed < cfg.green
    ? { ...base, phase: "green", remaining: cfg.green - elapsed, duration: cfg.green }
    : { ...base, phase: "red", remaining: total - elapsed, duration: cfg.red };
}

/**
 * When a user taps "just turned green/red" on an already-calibrated manual signal,
 * infer and correct integer-second cycle drift (e.g. 119s -> 120s) from accumulated offset.
 * Returns null if drift is too small, too large (likely TOD/manual mismatch), or too recent.
 */
export function calibrateManualCycleOnSync(stateInput, newPhase, now = Date.now()) {
  const cur = computeManualState(stateInput, now);
  if (!cur.hasCycle || !cur.anchor || !cur.slotMatch) return null;
  if (newPhase !== "red" && newPhase !== "green") return null;

  const elapsedSec = (now - cur.anchor.ts) / 1000;
  const total = cur.cfg.red + cur.cfg.green;
  if (elapsedSec < total * 2 || elapsedSec > 21600) return null;

  const offset = cur.anchor.phase === newPhase
    ? 0
    : (cur.anchor.phase === "red" ? cur.cfg.red : cur.cfg.green);
  const cycles = Math.round((elapsedSec - offset) / total);
  if (cycles < 2) return null;

  const driftSec = elapsedSec - (cycles * total + offset);
  const maxDrift = Math.min(25, total * 0.25);
  if (Math.abs(driftSec) < 0.8 || Math.abs(driftSec) > maxDrift) return null;

  const perCycle = driftSec / cycles;
  const rawDelta = Math.sign(perCycle) * Math.round(Math.abs(perCycle));
  const deltaTotal = Math.max(-3, Math.min(3, rawDelta));
  if (!deltaTotal) return null;

  let newRed = cur.cfg.red;
  let newGreen = cur.cfg.green;
  if (newRed + deltaTotal >= 10 && newRed + deltaTotal <= 300) {
    newRed += deltaTotal;
  } else if (newGreen + deltaTotal >= 5 && newGreen + deltaTotal <= 180) {
    newGreen += deltaTotal;
  } else {
    return null;
  }

  return {
    red: newRed,
    green: newGreen,
    deltaTotal,
    cycles,
    driftSec: Math.round(driftSec * 10) / 10,
  };
}

/**
 * Resolve intersection direction geometry transparently through `{"ref": "<canonicalKey>"}` aliases.
 */
export function resolveDirGeometry(ix, dirKey) {
  if (!ix || !ix.dirs) return null;
  let curKey = dirKey;
  let isAlias = false;
  for (let hops = 0; hops < 4; hops++) {
    const raw = ix.dirs[curKey];
    if (!raw) return null;
    if (raw.ref) {
      curKey = raw.ref;
      isAlias = true;
      continue;
    }
    if (!raw.p1 || !raw.p2) return null;
    return {
      p1: raw.p1,
      p2: raw.p2,
      src: raw.src || "road",
      canonicalKey: curKey,
      isAlias,
    };
  }
  return null;
}

/**
 * Compute pure geometry vectors for a direction stripe (no Kakao Maps dependency).
 */
export function computeDirVectors(ix, dirKey) {
  const geom = resolveDirGeometry(ix, dirKey);
  if (!geom) return null;
  const { p1, p2, src, canonicalKey, isAlias } = geom;
  const midLat = (p1[0] + p2[0]) / 2;
  const midLng = (p1[1] + p2[1]) / 2;
  const cosLatM = 111320 * Math.cos(ix.lat * Math.PI / 180);
  const dy = (midLat - ix.lat) * 111320;
  const dx = (midLng - ix.lng) * cosLatM;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const pushM = Math.max(36, len + 12);
  const carMid = [ix.lat + (uy * pushM) / 111320, ix.lng + (ux * pushM) / cosLatM];
  const driveDeg = Math.round(Math.atan2(-ux, -uy) * 180 / Math.PI);
  return { p1, p2, mid: [midLat, midLng], carMid, driveDeg, src, canonicalKey, isAlias };
}

/**
 * Walking reachability helper for pedestrians when GPS is active (within 600m).
 * Assumes comfortable walking speed 1.2 m/s (~4.3 km/h) and brisk walk 1.6 m/s (~5.8 km/h).
 */
export function computeWalkAdvice(distM, phase, remSec) {
  if (distM == null || Number.isNaN(distM) || distM < 0 || distM > 600) return null;
  if (remSec == null || Number.isNaN(remSec) || phase === "unset") return null;

  const d = Math.round(distM);
  const walkSec = Math.round(distM / 1.2);
  const fastSec = Math.round(distM / 1.6);

  if (d <= 15) {
    if (phase === "green") {
      return {
        tone: remSec <= 5 ? "hurry" : "go",
        label: remSec <= 5 ? "곧 빨강불 · 서둘러 건너세요" : "바로 앞 · 지금 건널 수 있어요",
        detail: "현재 위치 기준 " + d + "m",
      };
    }
    if (phase === "yellow") {
      return { tone: "wait", label: "정리 신호 · 다음 초록을 기다리세요", detail: "현재 위치 기준 " + d + "m" };
    }
    return {
      tone: "wait",
      label: "바로 앞 · 초록불까지 약 " + Math.max(0, Math.round(remSec)) + "초",
      detail: "현재 위치 기준 " + d + "m",
    };
  }

  if (phase === "green") {
    if (remSec >= walkSec + 5) {
      return {
        tone: "go",
        label: "지금 출발하면 여유 있게 건너요",
        detail: "약 " + d + "m · 도보 " + walkSec + "초",
      };
    }
    if (remSec >= fastSec + 2) {
      return {
        tone: "hurry",
        label: "서두르면 건널 수 있어요",
        detail: "약 " + d + "m · 빠른 걸음 " + fastSec + "초",
      };
    }
    return {
      tone: "wait",
      label: "다음 신호에 건너는 게 안전해요",
      detail: "약 " + d + "m · 도착 전 빨강 전환 예상",
    };
  }

  if (phase === "yellow") {
    return {
      tone: "wait",
      label: "황색 정리 중 · 다음 초록을 기다리세요",
      detail: "약 " + d + "m · 도보 " + walkSec + "초",
    };
  }

  // Red
  const waitAtCrosswalk = Math.round(remSec - walkSec);
  if (waitAtCrosswalk <= 2 && waitAtCrosswalk >= -10) {
    return {
      tone: "go",
      label: "지금 출발하면 도착 시 딱 초록불!",
      detail: "약 " + d + "m · 도보 " + walkSec + "초",
    };
  }
  if (waitAtCrosswalk > 2) {
    return {
      tone: "wait",
      label: "도착 후 약 " + waitAtCrosswalk + "초 대기 예상",
      detail: "약 " + d + "m · 도보 " + walkSec + "초",
    };
  }
  return {
    tone: "go",
    label: "도착할 때쯤 초록불이 켜져 있어요",
    detail: "약 " + d + "m · 도보 " + walkSec + "초",
  };
}

/**
 * Resolve compass rotation degree for vehicle driving INTO an intersection from direction key.
 */
export function getCarDriveDeg(dirKey) {
  const d = DIR_BY_KEY[dirKey];
  return (((d ? d.angle : 0) + 180) % 360);
}

/**
 * Extract raw phase+sec direction map from a Seoul T-Data 10381 item for cycle learning.
 */
export function extractSeoulDirMap(item, fetchedAt = Date.now()) {
  const dirMap = {};
  if (!item) return dirMap;
  for (const d of DIRS) {
    for (const spec of SEOUL_KINDS) {
      const st = item[d.k + spec.suf + "StatNm"];
      const cs = item[d.k + spec.suf + "RmdrCs"];
      if (!st) continue;
      const sec = parseSeoulSec(cs, fetchedAt, fetchedAt);
      if (sec !== null) {
        dirMap[d.k + "_" + spec.kind] = { phase: parsePhase(st), sec };
      }
    }
  }
  return dirMap;
}

/**
 * Compare learned prediction against a fresh live Seoul API item.
 * Passes when all comparable directions match color and are within +-2 seconds.
 */
export function comparePredictedVsLive(learnedRec, liveItem, now = Date.now()) {
  const pred = extractSeoulSignals(null, learnedRec, now);
  const live = extractSeoulSignals({ item: liveItem, fetchedAt: now }, null, now);
  const liveByKey = new Map(live.signals.map(s => [s.key, s]));

  const samples = [];
  let colorMatches = 0;
  let passedCount = 0;
  let sumDiff = 0;
  let maxDiffSec = 0;

  for (const p of pred.signals) {
    const l = liveByKey.get(p.key);
    if (!l || p.sec == null || l.sec == null) continue;
    const colorMatch = p.phase === l.phase;
    const diffSec = Math.abs(p.sec - l.sec);
    const passed = colorMatch && diffSec <= 2;
    if (colorMatch) colorMatches++;
    if (passed) passedCount++;
    sumDiff += diffSec;
    if (diffSec > maxDiffSec) maxDiffSec = diffSec;
    samples.push({
      key: p.key,
      label: (p.dir?.label || p.dirKey) + " " + p.label,
      predPhase: p.phase,
      predSec: p.sec,
      livePhase: l.phase,
      liveSec: l.sec,
      diffSec,
      colorMatch,
      passed,
    });
  }

  const compared = samples.length;
  const avgDiffSec = compared ? Math.round((sumDiff / compared) * 10) / 10 : null;
  const status = compared === 0
    ? "no_pred"
    : (colorMatches === compared && maxDiffSec <= 2 ? "passed" : "drifted");

  return {
    compared,
    colorMatches,
    passedCount,
    avgDiffSec,
    maxDiffSec: compared ? maxDiffSec : null,
    status,
    samples: samples.slice(0, 6),
  };
}
