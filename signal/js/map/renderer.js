import { DIRS, PHASE_COLORS, REGIONS } from "../config.js";
import {
  getCwGeometry,
  getManualStateForCw,
  isAdminHidden,
  isSeoulLearnedPreloaded,
  loadGroups,
  loadHiddenSet,
} from "../api/firebase.js";
import {
  activateSeoulRegion,
  checkSeoulZeroRefresh,
  fetchSeoulLive,
  setUlsanPolling,
} from "../api/relay.js";
import {
  boundsOverlap,
  distMeters,
  extractSeoulSignals,
  extractUlsanSignals,
  fmtMMSS,
  fmtSec,
  getCarDriveDeg,
  isUsableLearnedSnapshot,
  resolveDirGeometry,
} from "../signal-engine.js";
import { store } from "../state.js";
import { getMap, panToLocation } from "./kakao-map.js";

// Overlay stores
let clusterOverlays = [];
let anyangOverlays = {}; // id -> { pin, el, zebraBg, zebraDash, isPill, phase, lastKey }
let seoulCenterOverlays = {}; // id -> { ov, el, ix, lastKey }
let seoulDirOverlays = {}; // id -> { dirKey -> { base, dash, lbl, el, lastKey } }
let ulsanOverlays = {}; // id -> { ov, el, ix, lastKey }

let visibleSeoulIds = [];
let tickTimer = null;
let onSelectCallback = null;
let onRegionBannerCallback = null;
let onEmptyFilterCallback = null;
let autoSwitchedUlsanOnce = false;

export function setRendererCallbacks({ onSelect, onRegionBanner, onEmptyFilter }) {
  onSelectCallback = onSelect;
  onRegionBannerCallback = onRegionBanner;
  onEmptyFilterCallback = onEmptyFilter;
}

export function arrowSvg(type, deg, color) {
  if (type === "straight") {
    return (
      '<svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true" style="flex:0 0 10px;transform:rotate(' +
      deg +
      'deg);display:block;"><path d="M8 14V3M8 3L3.5 7.5M8 3L12.5 7.5" stroke="' +
      color +
      '" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'
    );
  }
  if (type === "uturn") {
    return (
      '<svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true" style="flex:0 0 10px;transform:rotate(' +
      deg +
      'deg);display:block;"><path d="M11 14V7a3 3 0 0 0-6 0v5M5 12L2.5 9.5M5 12L7.5 9.5" stroke="' +
      color +
      '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'
    );
  }
  return (
    '<svg width="10" height="10" viewBox="0 0 16 16" aria-hidden="true" style="flex:0 0 10px;transform:rotate(' +
    deg +
    'deg);display:block;"><path d="M11 14V8C11 6.3 9.7 5 8 5H3M3 5L6.5 1.8M3 5L6.5 8.2" stroke="' +
    color +
    '" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'
  );
}

function clearClusters() {
  for (const ov of clusterOverlays) ov.setMap(null);
  clusterOverlays = [];
}

function clearAnyangOverlays() {
  for (const o of Object.values(anyangOverlays)) {
    o.pin.setMap(null);
    if (o.zebraBg) o.zebraBg.setMap(null);
    if (o.zebraDash) o.zebraDash.setMap(null);
  }
  anyangOverlays = {};
}

function clearSeoulDirEntry(id) {
  const m = seoulDirOverlays[id];
  if (!m) return;
  for (const s of Object.values(m)) {
    if (s.base) s.base.setMap(null);
    if (s.dash) s.dash.setMap(null);
    if (s.lbl) s.lbl.setMap(null);
  }
  delete seoulDirOverlays[id];
}

function clearSeoulOverlays() {
  for (const o of Object.values(seoulCenterOverlays)) o.ov.setMap(null);
  seoulCenterOverlays = {};
  for (const id of Object.keys(seoulDirOverlays)) clearSeoulDirEntry(id);
  visibleSeoulIds = [];
}

function clearUlsanOverlays() {
  for (const o of Object.values(ulsanOverlays)) o.ov.setMap(null);
  ulsanOverlays = {};
}

function anyangZebraPath(cw) {
  const p = getCwGeometry(cw);
  if (p.p1 && p.p2) {
    return [
      new kakao.maps.LatLng(p.p1.lat, p.p1.lng),
      new kakao.maps.LatLng(p.p2.lat, p.p2.lng),
    ];
  }
  const halfM = Math.max(5, Math.min(20, (p.lengthNum || cw.lengthNum || 14) / 2));
  const rad = (((p.angle !== undefined ? p.angle : cw.angle) || 0) * Math.PI) / 180;
  const cosLatM = 111320 * Math.cos(p.lat * Math.PI / 180);
  const dx = Math.cos(rad) * halfM;
  const dy = Math.sin(rad) * halfM;
  const dLat = -dy / 111320;
  const dLng = dx / cosLatM;
  return [
    new kakao.maps.LatLng(p.lat - dLat, p.lng - dLng),
    new kakao.maps.LatLng(p.lat + dLat, p.lng + dLng),
  ];
}

function isSelected(region, id) {
  return !!(store.selected && store.selected.region === region && String(store.selected.id) === String(id));
}

function renderGridClusters(map, points, isCar) {
  clearClusters();
  if (!points.length) return;
  const proj = map.getProjection();
  if (!proj) return;
  const cell = 58;
  const buckets = new Map();
  for (const pt of points) {
    const cp = proj.containerPointFromCoords(new kakao.maps.LatLng(pt.lat, pt.lng));
    if (!cp) continue;
    const key = Math.floor(cp.x / cell) + ":" + Math.floor(cp.y / cell);
    let b = buckets.get(key);
    if (!b) {
      b = { latSum: 0, lngSum: 0, count: 0 };
      buckets.set(key, b);
    }
    b.latSum += pt.lat;
    b.lngSum += pt.lng;
    b.count += 1;
  }

  for (const b of buckets.values()) {
    const cLat = b.latSum / b.count;
    const cLng = b.lngSum / b.count;
    const size = b.count >= 50 ? 44 : (b.count >= 15 ? 38 : 32);
    const el = document.createElement("button");
    el.type = "button";
    el.className = "map-cluster-bubble" + (isCar ? " car" : " ped");
    el.textContent = b.count + "곳";
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      panToLocation(cLat, cLng, Math.max(3, map.getLevel() - 2));
    });
    const ov = new kakao.maps.CustomOverlay({
      position: new kakao.maps.LatLng(cLat, cLng),
      content: el,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 25,
    });
    ov.setMap(map);
    clusterOverlays.push(ov);
  }
}

function renderRegionBubbles(map, now) {
  clearAnyangOverlays();
  clearSeoulOverlays();
  clearUlsanOverlays();
  clearClusters();

  const hidden = loadHiddenSet();
  const isPed = store.signalMode === "ped";
  const anyangCount = isPed
    ? store.allCrosswalks.filter(cw => {
        if (!cw.lat || !cw.lon || hidden.has(cw.id) || isAdminHidden(cw.id)) return false;
        if (cw.hasSignal === false && !cw.custom) return false;
        if (store.onlyIntersections && cw.isIntersection === false && !cw.custom) return false;
        if (store.onlyCalibrated && !getManualStateForCw(cw, now).anchor) return false;
        return true;
      }).length
    : 0;

  const seoulCount = store.onlyCalibrated
    ? store.seoulMap.filter(ix =>
        (store.seoulLive[ix.id] && store.seoulLive[ix.id].item) ||
        isUsableLearnedSnapshot(store.learnedMem["seoul:" + ix.id], now)
      ).length
    : (store.seoulMap.length || REGIONS.seoul.defaultCount);

  const ulsanCount = !isPed
    ? (store.onlyCalibrated
        ? store.ulsanMap.filter(ix => store.ulsanLive[ix.crsrdId] || store.learnedMem["ulsan:" + ix.crsrdId]).length
        : (store.ulsanMap.length || REGIONS.ulsan.defaultCount))
    : 0;

  const items = [
    { ...REGIONS.seoul, count: seoulCount },
    { ...REGIONS.anyang, count: anyangCount },
    { ...REGIONS.ulsan, count: ulsanCount },
  ];

  for (const rg of items) {
    if (!rg.count) continue;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "map-region-bubble";
    el.style.setProperty("--region-color", rg.color);
    el.innerHTML =
      '<span class="mrb-name">' + rg.name + '</span>' +
      '<span class="mrb-count">' + rg.count.toLocaleString() + '</span>';
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      panToLocation(rg.center.lat, rg.center.lng, rg.lv);
    });
    const ov = new kakao.maps.CustomOverlay({
      position: new kakao.maps.LatLng(rg.center.lat, rg.center.lng),
      content: el,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 30,
    });
    ov.setMap(map);
    clusterOverlays.push(ov);
  }
}

function buildCarPillHtml(signals, maxItems = 6) {
  const parts = [];
  for (const s of signals) {
    if (s.isPed) continue;
    if (s.kind !== "st" && s.kind !== "lt" && s.kind !== "ut" && s.kind !== "bus") continue;
    const col = PHASE_COLORS[s.phase]?.main || "#94a3b8";
    const deg = getCarDriveDeg(s.dirKey);
    const secTxt = s.sec !== null ? String(s.sec) : "";
    const iconHtml = s.kind === "bus"
      ? '<span style="font-size:9px;font-weight:800;line-height:1;letter-spacing:-0.03em;">버스</span>'
      : arrowSvg(s.kind === "lt" ? "left" : (s.kind === "ut" ? "uturn" : "straight"), deg, col);
    parts.push(
      '<span class="car-pill-item" style="color:' + col + ';">' +
        iconHtml +
        (secTxt !== "" ? '<span>' + secTxt + '</span>' : '') +
      '</span>'
    );
    if (parts.length >= maxItems) break;
  }
  if (!parts.length) return "";
  return parts.join('<span class="car-pill-sep">·</span>');
}

function pickSummaryColor(signals, isPedMode) {
  const filtered = signals.filter(s => (isPedMode ? s.isPed : !s.isPed));
  if (!filtered.length) return { phase: "unset", sec: null };
  // Prioritize green > yellow > red
  const green = filtered.find(s => s.phase === "green");
  if (green) return { phase: "green", sec: green.sec };
  const yellow = filtered.find(s => s.phase === "yellow");
  if (yellow) return { phase: "yellow", sec: yellow.sec };
  return { phase: "red", sec: filtered[0].sec };
}

function matchesStatusFilter(isRegistered) {
  if (store.filterStatus === "registered") return isRegistered;
  if (store.filterStatus === "unregistered") return !isRegistered;
  return true;
}

// ===== Anyang Rendering =====

function renderAnyangViewport(map, sw, ne, lv, now) {
  if (lv >= 6) {
    clearAnyangOverlays();
    return;
  }
  const hidden = loadHiddenSet();
  const activeIds = new Set();
  const GROUP_COLORS = ["#38bdf8", "#a78bfa", "#f472b6", "#2dd4bf", "#fb923c", "#818cf8", "#e879f9", "#60a5fa"];
  const groupColorById = new Map();
  const gmap = loadGroups();
  Object.keys(gmap).sort().forEach((gk, gIdx) => {
    const members = Array.isArray(gmap[gk]) ? gmap[gk] : [];
    if (members.length < 2) return;
    const col = GROUP_COLORS[gIdx % GROUP_COLORS.length];
    members.forEach(mid => groupColorById.set(String(mid), col));
  });

  for (const cw of store.allCrosswalks) {
    if (!cw.lat || !cw.lon || hidden.has(cw.id) || isAdminHidden(cw.id)) continue;
    if (cw.hasSignal === false && !cw.custom) continue;
    const cwMode = cw.signalType === "car" ? "car" : "ped";
    if (cwMode !== store.signalMode) continue;

    const p = getCwGeometry(cw);
    if (p.lat < sw.getLat() || p.lat > ne.getLat() || p.lng < sw.getLng() || p.lng > ne.getLng()) continue;

    const st = getManualStateForCw(cw, now);
    if (!matchesStatusFilter(!!st.anchor)) continue;
    activeIds.add(cw.id);

    const isSel = isSelected("anyang", cw.id);
    const phase = st.anchor ? st.phase : "unset";
    const hasTimer = !!(st.anchor && st.hasCycle && st.remaining != null);
    const soon = hasTimer && st.remaining <= 5;
    const isDot = lv === 5 && !hasTimer;
    const isCarCustom = cwMode === "car";
    const grpCol = groupColorById.get(String(cw.id)) || "";
    const posKey = p.lat.toFixed(6) + "," + p.lng.toFixed(6) + "," + (p.p1 ? p.p1.lat.toFixed(6) + "," + p.p1.lng.toFixed(6) : "");
    const stateKey = [lv, cwMode, phase, hasTimer ? fmtMMSS(st.remaining) : "", isSel ? 1 : 0, soon ? 1 : 0, posKey, grpCol].join("|");

    let o = anyangOverlays[cw.id];
    if (!o || o.isDot !== isDot || o.hasTimer !== hasTimer || o.isCarCustom !== isCarCustom) {
      if (o) {
        o.pin.setMap(null);
        if (o.zebraBg) o.zebraBg.setMap(null);
        if (o.zebraDash) o.zebraDash.setMap(null);
      }

      let zebraBg = null;
      let zebraDash = null;
      if (!isDot && !isCarCustom) {
        const path = anyangZebraPath(cw);
        const pc = PHASE_COLORS[phase];
        zebraBg = new kakao.maps.Polyline({
          path,
          strokeWeight: isSel ? 12 : (phase !== "unset" ? 10 : 6),
          strokeColor: isSel ? "#fee500" : pc.stripe,
          strokeOpacity: phase !== "unset" ? 0.96 : 0.48,
          strokeStyle: "solid",
          zIndex: isSel ? 8 : (phase !== "unset" ? 4 : 2),
        });
        zebraDash = new kakao.maps.Polyline({
          path,
          strokeWeight: isSel ? 6 : (phase !== "unset" ? 5 : 3),
          strokeColor: pc.dash,
          strokeOpacity: phase !== "unset" ? 0.98 : 0.68,
          strokeStyle: "shortdash",
          zIndex: isSel ? 9 : 5,
        });
        zebraBg.setMap(map);
        zebraDash.setMap(map);
        kakao.maps.event.addListener(zebraBg, "click", () => {
          if (onSelectCallback) onSelectCallback({ region: "anyang", id: cw.id });
        });
        kakao.maps.event.addListener(zebraDash, "click", () => {
          if (onSelectCallback) onSelectCallback({ region: "anyang", id: cw.id });
        });
      }

      const wrap = document.createElement("button");
      wrap.type = "button";
      wrap.className = "cw-hit" + (isSel ? " selected" : "");
      wrap.setAttribute("aria-label", cw.name);
      wrap.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isDot) panToLocation(p.lat, p.lng, 3);
        if (onSelectCallback) onSelectCallback({ region: "anyang", id: cw.id });
      });

      const pin = new kakao.maps.CustomOverlay({
        position: new kakao.maps.LatLng(p.lat, p.lng),
        content: wrap,
        xAnchor: 0.5,
        yAnchor: (!isDot && hasTimer && !isCarCustom) ? 1.45 : 0.5,
        zIndex: isSel ? 24 : (hasTimer ? 16 : 8),
      });
      pin.setMap(map);
      o = { pin, el: wrap, zebraBg, zebraDash, isDot, hasTimer, isCarCustom, lastKey: "", lastPosKey: posKey };
      anyangOverlays[cw.id] = o;
    }

    if (o.lastKey !== stateKey) {
      o.lastKey = stateKey;
      if (o.lastPosKey !== posKey) {
        o.lastPosKey = posKey;
        o.pin.setPosition(new kakao.maps.LatLng(p.lat, p.lng));
        if (o.zebraBg && o.zebraDash) {
          const path = anyangZebraPath(cw);
          o.zebraBg.setPath(path);
          o.zebraDash.setPath(path);
        }
      }
      o.el.className = "cw-hit" + (isSel ? " selected" : "") + (grpCol ? " grouped" : "");
      if (grpCol) o.el.style.setProperty("--grp-col", grpCol);
      else o.el.style.removeProperty("--grp-col");
      if (isDot) {
        const col = PHASE_COLORS[phase].main;
        o.el.innerHTML = '<span class="map-dot ' + cwMode + '" style="background:' + col + ';border-radius:' + (isCarCustom ? "3px" : "50%") + ';"></span>';
      } else if (isCarCustom) {
        const col = PHASE_COLORS[phase].main;
        o.el.innerHTML =
          '<span class="sig-node-btn car-pill' + (hasTimer ? " live" : "") + (isSel ? " selected" : "") + '" style="transform:none;">' +
            '<span class="car-pill-item" style="color:' + col + ';">' +
              arrowSvg("straight", 0, col) +
              (hasTimer ? '<span>' + Math.max(0, Math.round(st.remaining)) + '</span>' : '') +
            '</span>' +
          '</span>';
      } else if (hasTimer) {
        o.el.innerHTML =
          '<span class="cw-pill ' + phase + (soon ? " soon" : "") + '">' +
            '<span class="lamp"></span><span>' + fmtMMSS(st.remaining) + '</span>' +
          '</span>';
      } else {
        o.el.innerHTML = '<span class="cw-dot ' + phase + (cw.isIntersection === false ? " mid" : "") + '"></span>';
      }
      if (o.zebraBg && o.zebraDash) {
        const pc = PHASE_COLORS[phase];
        o.zebraBg.setOptions({
          strokeWeight: isSel ? 12 : (phase !== "unset" ? 10 : 6),
          strokeColor: isSel ? "#fee500" : pc.stripe,
          strokeOpacity: isSel ? 0.98 : (phase !== "unset" ? 0.96 : 0.48),
          zIndex: isSel ? 8 : (phase !== "unset" ? 4 : 2),
        });
        o.zebraDash.setOptions({
          strokeWeight: isSel ? 6 : (phase !== "unset" ? 5 : 3),
          strokeColor: pc.dash,
          strokeOpacity: isSel ? 1 : (phase !== "unset" ? 0.98 : 0.68),
          zIndex: isSel ? 9 : 5,
        });
      }
      o.pin.setZIndex(isSel ? 24 : (hasTimer ? 16 : 8));
    }
  }

  for (const id of Object.keys(anyangOverlays)) {
    if (!activeIds.has(id)) {
      const o = anyangOverlays[id];
      o.pin.setMap(null);
      if (o.zebraBg) o.zebraBg.setMap(null);
      if (o.zebraDash) o.zebraDash.setMap(null);
      delete anyangOverlays[id];
    }
  }
  return activeIds.size;
}

// ===== Seoul Rendering (Live + Learned Cycles + OSM Stripes + 16m Dedup) =====

function renderSeoulViewport(map, sw, ne, lv, now) {
  if (!store.activeRegions.seoul || !store.seoulMap.length || lv >= 6) {
    clearSeoulOverlays();
    return;
  }

  // Generous ~180m padding around viewport so crosswalks never vanish or flip to gray when an intersection center pans slightly off-screen
  const padLat = 0.0016;
  const padLng = 0.0020;
  const minLat = sw.getLat() - padLat;
  const maxLat = ne.getLat() + padLat;
  const minLng = sw.getLng() - padLng;
  const maxLng = ne.getLng() + padLng;

  const isPed = store.signalMode === "ped";
  const maxShown = lv <= 4 ? 140 : 180;
  const inView = [];
  for (const ix of store.seoulMap) {
    if (isAdminHidden(ix.id) || isAdminHidden("seoul_" + ix.id)) continue;
    if (ix.lat >= minLat && ix.lat <= maxLat && ix.lng >= minLng && ix.lng <= maxLng) {
      const extracted = extractSeoulSignals(store.seoulLive[ix.id], store.learnedMem["seoul:" + ix.id], now);
      const manualCheck = !extracted.hasData ? getManualStateForCw({ id: "seoul_" + ix.id }, now) : null;
      const isReg = extracted.hasData || !!(manualCheck && manualCheck.anchor);
      if (!matchesStatusFilter(isReg)) continue;
      const modeSigCount = extracted.signals.filter(s => (isPed ? s.isPed : !s.isPed)).length;
      const isSecondary = (ix.name || "").includes("연등") ? 1 : 0;
      inView.push({ ix, extracted, modeSigCount, isSecondary });
      if (inView.length >= maxShown) break;
    }
  }

  // Deterministic mode-aware priority:
  // 1) Has signals for CURRENT mode (ped or car) > 2) live > learned > none > 3) main intersection > (연등) > 4) stable numeric ID
  const rank = (src) => (src === "live" ? 2 : (src === "learned" ? 1 : 0));
  inView.sort((a, b) =>
    (Number(b.modeSigCount > 0) - Number(a.modeSigCount > 0)) ||
    (rank(b.extracted.source) - rank(a.extracted.source)) ||
    (a.isSecondary - b.isSecondary) ||
    (Number(a.ix.id) - Number(b.ix.id))
  );

  visibleSeoulIds = inView
    .filter(({ ix }) => ix.lat >= sw.getLat() && ix.lat <= ne.getLat() && ix.lng >= sw.getLng() && ix.lng <= ne.getLng())
    .map(x => String(x.ix.id));

  const claimedMids = [];
  const isNearClaimed = (lat, lng) => {
    const cosLatM = 111320 * Math.cos(lat * Math.PI / 180);
    for (let i = 0; i < claimedMids.length; i++) {
      const dy = (lat - claimedMids[i][0]) * 111320;
      const dx = (lng - claimedMids[i][1]) * cosLatM;
      if (dy * dy + dx * dx < 256) return true; // 16m global dedup for ped stripes
    }
    return false;
  };

  const claimedCarCenters = [];
  const isNearCarCenter = (lat, lng) => {
    const cosLatM = 111320 * Math.cos(lat * Math.PI / 180);
    for (let i = 0; i < claimedCarCenters.length; i++) {
      const dy = (lat - claimedCarCenters[i][0]) * 111320;
      const dx = (lng - claimedCarCenters[i][1]) * cosLatM;
      if (dy * dy + dx * dx < 1024) return true; // 32m dedup for vehicle intersection pills (prevents 연등 overlap)
    }
    return false;
  };

  const activeIds = new Set();

  for (const { ix, extracted } of inView) {
    const id = String(ix.id);
    const isSel = isSelected("seoul", id);

    // In vehicle mode (lv <= 4), hide secondary/연등 intersection pills within 32m of a higher-priority pill
    if (!isPed && lv <= 4 && !isSel) {
      if (isNearCarCenter(ix.lat, ix.lng)) {
        if (seoulCenterOverlays[id]) seoulCenterOverlays[id].ov.setMap(null);
        clearSeoulDirEntry(id);
        continue;
      }
      claimedCarCenters.push([ix.lat, ix.lng]);
    }

    activeIds.add(id);

    // Ensure center overlay exists
    if (!seoulCenterOverlays[id]) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "sig-node-btn";
      el.title = ix.name || id;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (map.getLevel() >= 5) panToLocation(ix.lat, ix.lng, 3);
        if (onSelectCallback) onSelectCallback({ region: "seoul", id });
      });
      const ov = new kakao.maps.CustomOverlay({
        position: new kakao.maps.LatLng(ix.lat, ix.lng),
        content: el,
        xAnchor: 0,
        yAnchor: 0,
        zIndex: 14,
      });
      seoulCenterOverlays[id] = { ov, el, ix, lastKey: "" };
    }

    const centerEntry = seoulCenterOverlays[id];
    const summary = pickSummaryColor(extracted.signals, isPed);
    const isLearned = extracted.source === "learned";
    const carHtml = !isPed ? buildCarPillHtml(extracted.signals, lv === 5 ? 1 : 6) : "";
    const manualFallback = !extracted.hasData
      ? getManualStateForCw({ id: "seoul_" + id }, now)
      : null;
    const hasManual = !!(manualFallback && manualFallback.anchor);

    let drawnDirs = 0;
    if (lv <= 4 && isPed && ix.dirs) {
      if (!seoulDirOverlays[id]) seoulDirOverlays[id] = {};
      const dirStore = seoulDirOverlays[id];
      const seenKeys = new Set();

      // Index ped signals by direction key
      const pedByDir = new Map();
      for (const s of extracted.signals) {
        if (s.isPed) pedByDir.set(s.dirKey, s);
      }

      const cands = [];
      for (const d of DIRS) {
        const geom = resolveDirGeometry(ix, d.k);
        if (!geom) continue;
        const sig = pedByDir.get(d.k) || null;
        const isOsm = geom.src === "osm";
        // Option 1: Draw crosswalk stripe only when BOTH a real OSM crosswalk location and an API pedestrian signal exist
        if (!isOsm || !sig) continue;
        cands.push({ d, geom, sig, hasSig: true, isOsm: true, isCard: d.cardinal });
      }
      cands.sort((a, b) => Number(b.isCard) - Number(a.isCard));

      for (const c of cands) {
        const midLat = (c.geom.p1[0] + c.geom.p2[0]) / 2;
        const midLng = (c.geom.p1[1] + c.geom.p2[1]) / 2;
        if (isNearClaimed(midLat, midLng)) continue;
        claimedMids.push([midLat, midLng]);

        const phase = c.sig ? c.sig.phase : "unset";
        const sec = c.sig ? c.sig.sec : null;
        const soon = c.sig && sec !== null && sec <= 5;
        const pc = PHASE_COLORS[phase];
        const dk = c.d.k + "_p";
        seenKeys.add(dk);
        drawnDirs++;

        const dirKeyState = [phase, sec ?? "", isSel ? 1 : 0, isLearned ? 1 : 0, soon ? 1 : 0].join("|");
        if (!dirStore[dk]) {
          const path = [
            new kakao.maps.LatLng(c.geom.p1[0], c.geom.p1[1]),
            new kakao.maps.LatLng(c.geom.p2[0], c.geom.p2[1]),
          ];
          const base = new kakao.maps.Polyline({
            path,
            strokeWeight: phase !== "unset" ? 10 : 6,
            strokeColor: isSel ? "#fee500" : pc.stripe,
            strokeOpacity: phase !== "unset" ? 0.96 : 0.48,
            strokeStyle: "solid",
            zIndex: phase !== "unset" ? 6 : 2,
          });
          const dash = new kakao.maps.Polyline({
            path,
            strokeWeight: phase !== "unset" ? 5 : 3,
            strokeColor: pc.dash,
            strokeOpacity: phase !== "unset" ? 0.98 : 0.68,
            strokeStyle: "shortdash",
            zIndex: phase !== "unset" ? 7 : 3,
          });
          const el = document.createElement("button");
          el.type = "button";
          el.className = "ped-dir-pill";
          el.addEventListener("click", (e) => {
            e.stopPropagation();
            if (onSelectCallback) onSelectCallback({ region: "seoul", id, focusDirKey: c.d.k });
          });
          kakao.maps.event.addListener(base, "click", () => {
            if (onSelectCallback) onSelectCallback({ region: "seoul", id, focusDirKey: c.d.k });
          });
          kakao.maps.event.addListener(dash, "click", () => {
            if (onSelectCallback) onSelectCallback({ region: "seoul", id, focusDirKey: c.d.k });
          });
          const lbl = new kakao.maps.CustomOverlay({
            position: new kakao.maps.LatLng(midLat, midLng),
            content: el,
            xAnchor: 0,
            yAnchor: 0,
            zIndex: phase !== "unset" ? 14 : 5,
          });
          dirStore[dk] = { base, dash, lbl, el, lastKey: "" };
        }

        const s = dirStore[dk];
        if (s.lastKey !== dirKeyState) {
          s.lastKey = dirKeyState;
          s.base.setOptions({
            strokeWeight: isSel ? 12 : (phase !== "unset" ? 10 : 6),
            strokeColor: isSel ? "#fee500" : pc.stripe,
            strokeOpacity: isSel ? 0.98 : (phase !== "unset" ? 0.96 : 0.48),
            zIndex: isSel ? 9 : (phase !== "unset" ? 6 : 2),
          });
          s.dash.setOptions({
            strokeWeight: isSel ? 6 : (phase !== "unset" ? 5 : 3),
            strokeColor: pc.dash,
            strokeOpacity: isSel ? 1 : (phase !== "unset" ? 0.98 : 0.68),
            zIndex: isSel ? 10 : (phase !== "unset" ? 7 : 3),
          });
          s.el.className =
            "ped-dir-pill " +
            phase +
            (isSel ? " selected" : "") +
            (isLearned && phase !== "unset" ? " learned" : "") +
            (soon ? " soon" : "");
          s.el.textContent = phase !== "unset" ? fmtSec(sec) : "";
          s.lbl.setZIndex(isSel ? 22 : (phase !== "unset" ? 14 : 5));
        }
        if (!s.base.getMap()) s.base.setMap(map);
        if (!s.dash.getMap()) s.dash.setMap(map);
        if (!s.lbl.getMap()) s.lbl.setMap(map);
      }

      for (const dk of Object.keys(dirStore)) {
        if (!seenKeys.has(dk)) {
          const s = dirStore[dk];
          if (s.base) s.base.setMap(null);
          if (s.dash) s.dash.setMap(null);
          if (s.lbl) s.lbl.setMap(null);
        }
      }
    } else {
      clearSeoulDirEntry(id);
    }

    if (drawnDirs > 0) {
      if (centerEntry.ov.getMap()) centerEntry.ov.setMap(null);
      continue;
    }

    // Show center pill / dot (with optional manual fallback if user calibrated an unsupported Seoul intersection)
    const effPhase = summary.phase !== "unset" ? summary.phase : (hasManual ? manualFallback.phase : "unset");
    const effSec = summary.phase !== "unset" ? summary.sec : (hasManual && manualFallback.remaining != null ? Math.round(manualFallback.remaining) : null);
    const centerKey = [lv, isPed ? "ped" : "car", effPhase, effSec ?? "", carHtml, isSel ? 1 : 0, isLearned ? 1 : 0, hasManual ? 1 : 0].join("|");
    if (centerEntry.lastKey !== centerKey) {
      centerEntry.lastKey = centerKey;
      const tierZ = isSel ? 26 : (extracted.source === "live" ? 20 : (isLearned || hasManual ? 17 : 12));
      if (lv === 5 && (effPhase === "unset" || (!isPed && !carHtml && !hasManual))) {
        const col = PHASE_COLORS[effPhase].main;
        centerEntry.el.className = "sig-node-btn dot" + (isPed ? " ped" : " car") + (isSel ? " selected" : "");
        centerEntry.el.style.background = col;
        centerEntry.el.innerHTML = "";
      } else if (isPed) {
        centerEntry.el.style.background = "";
        const hasSig = effPhase !== "unset";
        centerEntry.el.className =
          "sig-node-btn ped-pill " +
          effPhase +
          (lv === 5 ? " compact" : "") +
          (isSel ? " selected" : "") +
          (isLearned && hasSig ? " learned" : "");
        centerEntry.el.textContent = hasSig ? fmtSec(effSec) : "";
      } else {
        centerEntry.el.style.background = "";
        const manualCarHtml = !carHtml && hasManual
          ? '<span class="car-pill-item" style="color:' + PHASE_COLORS[effPhase].main + ';">' +
              arrowSvg("straight", 0, PHASE_COLORS[effPhase].main) +
              (effSec !== null ? '<span>' + effSec + '</span>' : '') +
            '</span>'
          : "";
        const finalCarHtml = carHtml || manualCarHtml;
        centerEntry.el.className =
          "sig-node-btn car-pill" +
          (lv === 5 ? " compact" : "") +
          (finalCarHtml ? " live" : "") +
          (isSel ? " selected" : "") +
          (isLearned && carHtml ? " learned" : "");
        centerEntry.el.innerHTML =
          finalCarHtml ||
          '<span class="car-pill-item" style="color:#94a3b8;">' + arrowSvg("straight", 0, "#94a3b8") + '</span>';
      }
      centerEntry.ov.setZIndex(tierZ);
    }
    if (!centerEntry.ov.getMap()) centerEntry.ov.setMap(map);
  }

  for (const id of Object.keys(seoulCenterOverlays)) {
    if (!activeIds.has(id)) {
      seoulCenterOverlays[id].ov.setMap(null);
      clearSeoulDirEntry(id);
    }
  }
  return activeIds.size;
}

// ===== Ulsan Rendering =====

function renderUlsanViewport(map, sw, ne, lv, now) {
  if (!store.activeRegions.ulsan || !store.ulsanMap.length || lv >= 6) {
    clearUlsanOverlays();
    return;
  }

  const isPed = store.signalMode === "ped";
  const maxShown = lv <= 4 ? 120 : 180;
  const activeIds = new Set();
  let shown = 0;

  for (const ix of store.ulsanMap) {
    if (ix.lat < sw.getLat() || ix.lat > ne.getLat() || ix.lng < sw.getLng() || ix.lng > ne.getLng()) continue;
    const id = String(ix.crsrdId);
    if (isAdminHidden(id) || isAdminHidden("ulsan_" + id)) continue;
    const extracted = extractUlsanSignals(
      store.ulsanLive[id],
      store.ulsanPrevLive[id],
      store.ulsanFetchedAt,
      store.learnedMem["ulsan:" + id],
      now
    );

    if (!matchesStatusFilter(extracted.hasData)) continue;
    const hasRelevant = extracted.signals.some(s => (isPed ? s.isPed : !s.isPed));
    if (isPed && !hasRelevant) continue;

    if (shown >= maxShown) break;
    shown++;
    activeIds.add(id);

    if (!ulsanOverlays[id]) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "sig-node-btn";
      el.title = ix.crsrdNm || id;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (map.getLevel() >= 5) panToLocation(ix.lat, ix.lng, 3);
        if (onSelectCallback) onSelectCallback({ region: "ulsan", id });
      });
      const ov = new kakao.maps.CustomOverlay({
        position: new kakao.maps.LatLng(ix.lat, ix.lng),
        content: el,
        xAnchor: 0,
        yAnchor: 0,
        zIndex: 18,
      });
      ulsanOverlays[id] = { ov, el, ix, lastKey: "" };
    }

    const entry = ulsanOverlays[id];
    const isSel = isSelected("ulsan", id);
    const summary = pickSummaryColor(extracted.signals, isPed);
    const carHtml = !isPed ? buildCarPillHtml(extracted.signals, lv === 5 ? 1 : 6) : "";
    const stateKey = [lv, isPed ? "ped" : "car", summary.phase, summary.sec ?? "", carHtml, isSel ? 1 : 0].join("|");

    if (entry.lastKey !== stateKey) {
      entry.lastKey = stateKey;
      if (lv === 5 && (summary.phase === "unset" || (!isPed && !carHtml))) {
        entry.el.className = "sig-node-btn dot" + (isPed ? " ped" : " car") + (isSel ? " selected" : "");
        entry.el.style.background = PHASE_COLORS[summary.phase].main;
        entry.el.innerHTML = "";
      } else if (isPed) {
        entry.el.style.background = "";
        entry.el.className = "sig-node-btn ped-pill " + summary.phase + (lv === 5 ? " compact" : "") + (isSel ? " selected" : "");
        entry.el.textContent = fmtSec(summary.sec);
      } else {
        entry.el.style.background = "";
        entry.el.className = "sig-node-btn car-pill" + (lv === 5 ? " compact" : "") + (carHtml ? " live" : "") + (isSel ? " selected" : "");
        entry.el.innerHTML =
          carHtml ||
          '<span class="car-pill-item" style="color:#94a3b8;">' + arrowSvg("straight", 0, "#94a3b8") + '</span>';
      }
      entry.ov.setZIndex(isSel ? 24 : 18);
    }
    if (!entry.ov.getMap()) entry.ov.setMap(map);
  }

  for (const id of Object.keys(ulsanOverlays)) {
    if (!activeIds.has(id)) {
      ulsanOverlays[id].ov.setMap(null);
      delete ulsanOverlays[id];
    }
  }
  return activeIds.size;
}

// ===== Viewport Synchronization & Auto-Fetch =====

export function syncViewport({ fromTick = false } = {}) {
  const map = getMap();
  if (!map) return;
  const bounds = map.getBounds();
  if (!bounds) {
    setTimeout(() => syncViewport({ fromTick }), 150);
    return;
  }

  const lv = map.getLevel();
  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  const swLat = sw.getLat(), swLng = sw.getLng(), neLat = ne.getLat(), neLng = ne.getLng();
  const now = Date.now();

  const inSeoul = boundsOverlap(swLat, swLng, neLat, neLng, REGIONS.seoul.bounds);
  const inUlsan = boundsOverlap(swLat, swLng, neLat, neLng, REGIONS.ulsan.bounds);
  const inAnyang = boundsOverlap(swLat, swLng, neLat, neLng, REGIONS.anyang.bounds);

  const prevUlsan = store.activeRegions.ulsan;
  const prevSeoul = store.activeRegions.seoul;
  const prevAnyang = store.activeRegions.anyang;
  store.activeRegions = { seoul: inSeoul, anyang: inAnyang, ulsan: inUlsan };

  if (!fromTick) {
    if (inUlsan !== prevUlsan) setUlsanPolling(inUlsan);
    if (inSeoul && !prevSeoul) {
      activateSeoulRegion().then(() => syncViewport({ fromTick: false }));
    }
    if (inUlsan !== prevUlsan || inSeoul !== prevSeoul || inAnyang !== prevAnyang) {
      store.emit("regions:changed", store.activeRegions);
    }

    // Helpful auto-switch on first zoomed-in entry to Ulsan alone
    if (inUlsan && !inSeoul && !inAnyang && lv < 6 && store.signalMode === "ped" && !autoSwitchedUlsanOnce) {
      autoSwitchedUlsanOnce = true;
      store.signalMode = "car";
      store.emit("mode:changed", { mode: "car", autoReason: "ulsan" });
    }
    if (!inUlsan) autoSwitchedUlsanOnce = false;
  }

  // Inform inline mode-mismatch banner
  if (onRegionBannerCallback) {
    if (lv < 6 && inUlsan && !inSeoul && !inAnyang && store.signalMode === "ped") {
      onRegionBannerCallback({ text: "울산은 현재 차량 신호만 제공돼요", targetMode: "car", cta: "차량으로 보기" });
    } else if (lv < 6 && inAnyang && !inSeoul && !inUlsan && store.signalMode === "car") {
      onRegionBannerCallback({ text: "안양 평촌은 보행 신호만 제공돼요", targetMode: "ped", cta: "보행으로 보기" });
    } else {
      onRegionBannerCallback(null);
    }
  }

  if (lv >= 9) {
    renderRegionBubbles(map, now);
    return;
  }

  if (lv >= 6) {
    clearAnyangOverlays();
    clearSeoulOverlays();
    clearUlsanOverlays();

    const isPed = store.signalMode === "ped";
    const hidden = loadHiddenSet();
    const pts = [];

    if (isPed) {
      for (const cw of store.allCrosswalks) {
        if (!cw.lat || !cw.lon || hidden.has(cw.id) || isAdminHidden(cw.id)) continue;
        if (cw.hasSignal === false && !cw.custom) continue;
        if (store.onlyIntersections && cw.isIntersection === false && !cw.custom) continue;
        if (store.onlyCalibrated && !getManualStateForCw(cw, now).anchor) continue;
        if (cw.lat >= swLat && cw.lat <= neLat && cw.lon >= swLng && cw.lon <= neLng) {
          pts.push({ lat: cw.lat, lng: cw.lon });
        }
      }
    }

    if (inSeoul && store.seoulMap.length) {
      for (const ix of store.seoulMap) {
        if (
          store.onlyCalibrated &&
          !(store.seoulLive[ix.id] && store.seoulLive[ix.id].item) &&
          !isUsableLearnedSnapshot(store.learnedMem["seoul:" + ix.id], now)
        ) {
          continue;
        }
        if (ix.lat >= swLat && ix.lat <= neLat && ix.lng >= swLng && ix.lng <= neLng) {
          pts.push({ lat: ix.lat, lng: ix.lng });
        }
      }
    }

    if (!isPed && inUlsan && store.ulsanMap.length) {
      for (const ix of store.ulsanMap) {
        if (store.onlyCalibrated && !store.ulsanLive[ix.crsrdId] && !store.learnedMem["ulsan:" + ix.crsrdId]) {
          continue;
        }
        if (ix.lat >= swLat && ix.lat <= neLat && ix.lng >= swLng && ix.lng <= neLng) {
          pts.push({ lat: ix.lat, lng: ix.lng });
        }
      }
    }

    renderGridClusters(map, pts, !isPed);
    return;
  }

  clearClusters();
  const anyangCnt = renderAnyangViewport(map, sw, ne, lv, now) || 0;
  const seoulCnt = renderSeoulViewport(map, sw, ne, lv, now) || 0;
  const ulsanCnt = renderUlsanViewport(map, sw, ne, lv, now) || 0;

  if (onEmptyFilterCallback) {
    const visibleTotal = anyangCnt + seoulCnt + ulsanCnt;
    if (store.filterStatus !== "all" && visibleTotal === 0) {
      onEmptyFilterCallback(store.filterStatus);
    } else {
      onEmptyFilterCallback(null);
    }
  }

  // Smart Seoul auto-fetch on zoomed-in idle: ONLY after Firebase learned preload finishes,
  // and skip any intersection that already has a live cache OR an active learned/shared snapshot!
  if (!fromTick && inSeoul && lv <= 3 && store.seoulMap.length && isSeoulLearnedPreloaded()) {
    const center = map.getCenter();
    const cLat = center.getLat(), cLng = center.getLng();
    const candidates = [];
    for (const ix of store.seoulMap) {
      if (ix.lat < swLat || ix.lat > neLat || ix.lng < swLng || ix.lng > neLng) continue;
      if (store.seoulLive[ix.id]) continue;
      if (isUsableLearnedSnapshot(store.learnedMem["seoul:" + ix.id], now)) continue;
      candidates.push({ id: ix.id, d: distMeters(cLat, cLng, ix.lat, ix.lng) });
    }
    candidates.sort((a, b) => a.d - b.d);
    for (const c of candidates.slice(0, 3)) {
      fetchSeoulLive(c.id, { force: false });
    }
  }
}

export function startTickLoop(onTickExtra) {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(() => {
    if (document.hidden) return;
    const now = Date.now();
    const map = getMap();
    if (map && map.getLevel() <= 5) {
      checkSeoulZeroRefresh(visibleSeoulIds, now);
      syncViewport({ fromTick: true });
    }
    if (onTickExtra) onTickExtra(now);
  }, 1000);
}
