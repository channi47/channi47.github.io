import { FB_STATE_BASE, LEARNED_TTL_MS, LS_KEYS } from "../config.js";
import { calibrateManualCycleOnSync, computeManualState, getTodSlot, updateLearnedSnapshot } from "../signal-engine.js";
import { store } from "../state.js";

const LS_DEVICE_ID = "sig_v2_device_id";
const SS_CLIENT_IP = "sig_v2_client_ip";
let cachedIp = (() => {
  try { return sessionStorage.getItem(SS_CLIENT_IP) || null; } catch { return null; }
})();

function detectDeviceLabel() {
  try {
    const ua = navigator.userAgent || "";
    const os = /Android/i.test(ua) ? "Android"
      : /iPhone|iPad|iPod/i.test(ua) ? "iOS"
      : /Windows/i.test(ua) ? "Windows"
      : /Mac OS X/i.test(ua) ? "macOS"
      : /Linux/i.test(ua) ? "Linux" : "기타 OS";
    const br = /Whale/i.test(ua) ? "Whale"
      : /SamsungBrowser/i.test(ua) ? "Samsung"
      : /Edg/i.test(ua) ? "Edge"
      : /Chrome|CriOS/i.test(ua) ? "Chrome"
      : /Safari/i.test(ua) ? "Safari"
      : /Firefox|FxiOS/i.test(ua) ? "Firefox" : "브라우저";
    return os + " · " + br;
  } catch {
    return "알 수 없는 기기";
  }
}

export function getDeviceId() {
  try {
    let id = localStorage.getItem(LS_DEVICE_ID);
    if (!id) {
      id = "dev_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      localStorage.setItem(LS_DEVICE_ID, id);
    }
    return id;
  } catch {
    return "dev_anon";
  }
}

export function getClientIdentity() {
  return {
    deviceId: getDeviceId(),
    deviceLabel: detectDeviceLabel(),
    ip: cachedIp,
  };
}

function ipToKey(ip) {
  return String(ip || "").replace(/[.#$\[\]]/g, "_");
}

export function isCurrentUserBlocked() {
  const devId = getDeviceId();
  if (fbState.blocked_devices && fbState.blocked_devices[devId]) return true;
  if (cachedIp && fbState.blocked_ips && fbState.blocked_ips[ipToKey(cachedIp)]) return true;
  return false;
}

let visitorStarted = false;
let visitorHeartbeatTimer = null;

function recordVisitorPresence(incrementVisit = false) {
  if (typeof window === "undefined" || typeof fetch !== "function") return;
  const who = getClientIdentity();
  const now = Date.now();
  let firstSeen = now;
  let visits = 1;
  try {
    const savedFirst = Number(localStorage.getItem("sig_v2_first_seen"));
    if (savedFirst > 1700000000000) firstSeen = savedFirst;
    else localStorage.setItem("sig_v2_first_seen", String(now));

    let curVisits = Number(localStorage.getItem("sig_v2_visits")) || 0;
    if (incrementVisit && !sessionStorage.getItem("sig_v2_visit_counted")) {
      curVisits += 1;
      localStorage.setItem("sig_v2_visits", String(curVisits));
      sessionStorage.setItem("sig_v2_visit_counted", "1");
    }
    visits = Math.max(1, curVisits || 1);
  } catch {}

  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").slice(0, 160) : "";
  const lang = typeof navigator !== "undefined" ? (navigator.language || null) : null;
  const entry = {
    id: who.deviceId,
    deviceLabel: who.deviceLabel,
    ip: who.ip || null,
    screen: window.innerWidth + "x" + window.innerHeight,
    lang,
    ua: ua || null,
    mode: store.signalMode || "ped",
    lastTarget: store.selected?.name || null,
    lastTargetId: store.selected?.id ? String(store.selected.id) : null,
    firstSeen,
    lastSeen: now,
    visits,
  };
  if (!fbState.visitors) fbState.visitors = {};
  fbState.visitors[who.deviceId] = entry;
  fbPut("visitors/" + encodeURIComponent(who.deviceId), entry);
}

(function fetchIpOnce() {
  if (cachedIp || typeof fetch !== "function") return;
  fetch("https://api64.ipify.org?format=json")
    .then(r => (r.ok ? r.json() : null))
    .then(j => {
      if (j && j.ip) {
        cachedIp = String(j.ip);
        try { sessionStorage.setItem(SS_CLIENT_IP, cachedIp); } catch {}
        if (visitorStarted) recordVisitorPresence(false);
      }
    })
    .catch(() => {});
})();

function recordAuditLog(action, targetId, prevVal, nextVal) {
  const who = getClientIdentity();
  const at = Date.now();
  const logId = at + "_" + Math.random().toString(36).slice(2, 7);
  const screen = typeof window !== "undefined" ? (window.innerWidth + "x" + window.innerHeight) : null;
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "").slice(0, 160) : null;
  const entry = {
    id: String(targetId),
    action,
    deviceId: who.deviceId,
    deviceLabel: who.deviceLabel,
    ip: who.ip || null,
    screen,
    ua,
    mode: store.signalMode || "ped",
    prev: prevVal ?? null,
    next: nextVal ?? null,
    at,
  };
  if (!fbState.audit_logs) fbState.audit_logs = {};
  fbState.audit_logs[logId] = entry;
  fbPut("audit_logs/" + encodeURIComponent(logId), entry);
}

let fbState = {
  anchors: {},
  cfgs: {},
  positions: {},
  custom: {},
  hidden: {},
  admin_hidden: {},
  groups: {},
  tod: {},
  feedback: {},
  missing_reports: {},
  audit_logs: {},
  blocked_devices: {},
  blocked_ips: {},
  visitors: {},
};
let eventSource = null;
let seoulLearnedPreloaded = false;

function cfgKey(id) { return LS_KEYS.cfgPrefix + id; }
function anchorKey(id) { return LS_KEYS.anchorPrefix + id; }
function posKey(id) { return LS_KEYS.posPrefix + id; }

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

function fbPut(path, val) {
  return fetch(FB_STATE_BASE + "/" + path + ".json", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(val),
  }).catch(() => {});
}

function fbDelete(path) {
  return fetch(FB_STATE_BASE + "/" + path + ".json", { method: "DELETE" }).catch(() => {});
}

// ===== LocalStorage + Firebase Anyang CRUD =====

export function loadCustomCrosswalks() {
  const arr = readLS(LS_KEYS.custom, []);
  return Array.isArray(arr) ? arr : [];
}

export function loadHiddenSet() {
  const arr = readLS(LS_KEYS.hidden, []);
  return new Set(Array.isArray(arr) ? arr : []);
}

export function saveHiddenSet(set) {
  const arr = Array.from(set);
  try { localStorage.setItem(LS_KEYS.hidden, JSON.stringify(arr)); } catch {}
  store.emit("anyang:changed");
}

export function resetAllHidden() {
  try { localStorage.removeItem(LS_KEYS.hidden); } catch {}
  store.emit("anyang:changed");
}

export function isAdminHidden(id) {
  return !!(fbState.admin_hidden && fbState.admin_hidden[String(id)]);
}

export function loadGroups() {
  const g = readLS(LS_KEYS.groups, {});
  return g && typeof g === "object" ? g : {};
}

export function saveGroupsMap(gmap) {
  if (isCurrentUserBlocked()) return;
  const prev = loadGroups();
  try { localStorage.setItem(LS_KEYS.groups, JSON.stringify(gmap)); } catch {}
  fbState.groups = gmap;
  fbPut("groups", gmap);
  const firstGroup = Object.values(gmap).find(m => Array.isArray(m) && m.length >= 2) || [];
  recordAuditLog("group", firstGroup[0] || "groups", prev, gmap);
  store.emit("anyang:changed");
}

export function getGroupMembers(id) {
  const gmap = loadGroups();
  for (const members of Object.values(gmap)) {
    if (Array.isArray(members) && members.includes(id)) return members;
  }
  return [id];
}

export function loadTodAll() {
  const t = readLS(LS_KEYS.tod, {});
  return t && typeof t === "object" ? t : {};
}

export function loadTodForId(id) {
  const all = loadTodAll();
  const rec = all[id];
  return rec && typeof rec === "object" ? rec : {};
}

function saveTodSlot(id, slot, patch) {
  const all = loadTodAll();
  if (!all[id] || typeof all[id] !== "object") all[id] = {};
  const cur = all[id][slot] && typeof all[id][slot] === "object" ? all[id][slot] : {};
  const next = { ...cur, ...patch };
  all[id][slot] = next;
  try { localStorage.setItem(LS_KEYS.tod, JSON.stringify(all)); } catch {}
  if (!fbState.tod) fbState.tod = {};
  if (!fbState.tod[id]) fbState.tod[id] = {};
  fbState.tod[id][slot] = next;
  fbPut("tod/" + encodeURIComponent(id) + "/" + slot, next);
}

export function loadCfg(cwOrId) {
  const id = typeof cwOrId === "string" ? cwOrId : cwOrId.id;
  const o = readLS(cfgKey(id), null);
  if (o && o.red >= 10 && o.green >= 5) return o;
  return { red: null, green: null, measured: false };
}

export function saveCfg(id, red, green, measured = true) {
  if (isCurrentUserBlocked()) return;
  const obj = { red: Math.round(red), green: Math.round(green), measured: !!measured, by: getClientIdentity() };
  const slot = getTodSlot(Date.now());
  const members = getGroupMembers(id);
  if (!fbState.cfgs) fbState.cfgs = {};
  members.forEach(mid => {
    const prev = fbState.cfgs[mid] || loadCfg(mid);
    try { localStorage.setItem(cfgKey(mid), JSON.stringify(obj)); } catch {}
    fbState.cfgs[mid] = obj;
    fbPut("cfgs/" + encodeURIComponent(mid), obj);
    saveTodSlot(mid, slot, obj);
    if (mid === id) recordAuditLog("cfg", mid, prev?.red ? prev : null, obj);
  });
  store.emit("anyang:changed");
}

export function loadAnchor(id) {
  const o = readLS(anchorKey(id), null);
  if (o && typeof o.ts === "number") return o;
  return null;
}

export function saveAnchor(id, phase, customTs = null) {
  if (isCurrentUserBlocked()) return;
  const now = typeof customTs === "number" && !Number.isNaN(customTs) ? customTs : Date.now();
  const obj = { phase, ts: now, by: getClientIdentity() };
  const slot = getTodSlot(now);
  const members = getGroupMembers(id);
  if (!fbState.anchors) fbState.anchors = {};
  members.forEach(mid => {
    const prev = fbState.anchors[mid] || loadAnchor(mid);
    try { localStorage.setItem(anchorKey(mid), JSON.stringify(obj)); } catch {}
    fbState.anchors[mid] = obj;
    fbPut("anchors/" + encodeURIComponent(mid), obj);
    saveTodSlot(mid, slot, { phase, ts: now });
    if (mid === id) recordAuditLog("anchor", mid, prev || null, obj);
  });
  store.emit("anyang:changed");
}

export function syncAndAutoCalibrateAnchor(id, phase, now = Date.now()) {
  if (isCurrentUserBlocked()) return null;
  const curSlot = getTodSlot(now);
  const todAll = loadTodAll();
  const slotRec = (todAll[id] && typeof todAll[id] === "object") ? todAll[id][curSlot] : null;
  const cal = calibrateManualCycleOnSync(
    {
      baseCfg: loadCfg(id),
      baseAnchor: loadAnchor(id),
      slotRec,
    },
    phase,
    now
  );
  if (cal) {
    saveCfg(id, cal.red, cal.green, true);
  }
  saveAnchor(id, phase, now);
  return cal;
}

export function copyAnchorToMembers(anchor, members) {
  if (isCurrentUserBlocked()) return;
  if (!anchor || !Array.isArray(members)) return;
  if (!fbState.anchors) fbState.anchors = {};
  members.forEach(mid => {
    try { localStorage.setItem(anchorKey(mid), JSON.stringify(anchor)); } catch {}
    fbState.anchors[mid] = anchor;
    fbPut("anchors/" + encodeURIComponent(mid), anchor);
  });
  store.emit("anyang:changed");
}

export function syncGroupFromLeader(leaderId, members) {
  if (isCurrentUserBlocked() || !leaderId || !Array.isArray(members) || !members.length) return;
  const now = Date.now();
  const curSlot = getTodSlot(now);
  const leaderTod = loadTodForId(leaderId)[curSlot] || null;
  const baseCfg = loadCfg(leaderId);
  const baseAnchor = loadAnchor(leaderId);

  const effCfg = (leaderTod && leaderTod.red >= 10 && leaderTod.green >= 5)
    ? { red: leaderTod.red, green: leaderTod.green, measured: leaderTod.measured !== false }
    : (baseCfg && baseCfg.red >= 10 && baseCfg.green >= 5 ? baseCfg : null);

  const effAnchor = (leaderTod && typeof leaderTod.ts === "number" && leaderTod.phase)
    ? { phase: leaderTod.phase, ts: leaderTod.ts }
    : (baseAnchor && typeof baseAnchor.ts === "number" ? baseAnchor : null);

  if (!fbState.cfgs) fbState.cfgs = {};
  if (!fbState.anchors) fbState.anchors = {};

  members.forEach(mid => {
    if (effCfg) {
      try { localStorage.setItem(cfgKey(mid), JSON.stringify(effCfg)); } catch {}
      fbState.cfgs[mid] = effCfg;
      fbPut("cfgs/" + encodeURIComponent(mid), effCfg);
      saveTodSlot(mid, curSlot, effCfg);
    }
    if (effAnchor) {
      try { localStorage.setItem(anchorKey(mid), JSON.stringify(effAnchor)); } catch {}
      fbState.anchors[mid] = effAnchor;
      fbPut("anchors/" + encodeURIComponent(mid), effAnchor);
      saveTodSlot(mid, curSlot, { phase: effAnchor.phase, ts: effAnchor.ts });
    }
  });
  store.emit("anyang:changed");
}

export function resetSignal(id) {
  if (isCurrentUserBlocked()) return 0;
  const members = getGroupMembers(id);
  const todAll = loadTodAll();
  members.forEach(mid => {
    const prevAnchor = fbState.anchors?.[mid] || loadAnchor(mid);
    try {
      localStorage.removeItem(anchorKey(mid));
      localStorage.removeItem(cfgKey(mid));
    } catch {}
    delete todAll[mid];
    if (fbState.anchors) delete fbState.anchors[mid];
    if (fbState.cfgs) delete fbState.cfgs[mid];
    if (fbState.tod) delete fbState.tod[mid];
    fbDelete("anchors/" + encodeURIComponent(mid));
    fbDelete("cfgs/" + encodeURIComponent(mid));
    fbDelete("tod/" + encodeURIComponent(mid));
    if (mid === id && prevAnchor) recordAuditLog("reset", mid, prevAnchor, null);
  });
  try { localStorage.setItem(LS_KEYS.tod, JSON.stringify(todAll)); } catch {}
  store.emit("anyang:changed");
  return members.length;
}

export function getCwGeometry(cw) {
  const p = readLS(posKey(cw.id), null);
  if (p && typeof p.lat === "number" && typeof p.lon === "number") {
    return { lat: p.lat, lng: p.lon, p1: p.p1, p2: p.p2, lengthNum: p.lengthNum, angle: p.angle };
  }
  return { lat: cw.lat, lng: cw.lon, p1: cw.p1, p2: cw.p2, lengthNum: cw.lengthNum, angle: cw.angle };
}

export function setCwGeometry(id, p1, p2) {
  if (isCurrentUserBlocked()) return null;
  const cLat = (p1.lat + p2.lat) / 2;
  const cLng = (p1.lng + p2.lng) / 2;
  const cosLatM = 111320 * Math.cos(cLat * Math.PI / 180);
  const dx = (p2.lng - p1.lng) * cosLatM;
  const dy = -(p2.lat - p1.lat) * 111320;
  const len = Math.max(4, Math.hypot(dx, dy));
  const ang = ((Math.atan2(dy, dx) * 180) / Math.PI + 180) % 180;
  const prev = fbState.positions?.[id] || readLS(posKey(id), null);
  const obj = {
    lat: Number(cLat.toFixed(6)),
    lon: Number(cLng.toFixed(6)),
    p1: { lat: Number(p1.lat.toFixed(6)), lng: Number(p1.lng.toFixed(6)) },
    p2: { lat: Number(p2.lat.toFixed(6)), lng: Number(p2.lng.toFixed(6)) },
    lengthNum: Number(len.toFixed(1)),
    angle: Number(ang.toFixed(1)),
    by: getClientIdentity(),
  };
  try { localStorage.setItem(posKey(id), JSON.stringify(obj)); } catch {}
  if (!fbState.positions) fbState.positions = {};
  fbState.positions[id] = obj;
  fbPut("positions/" + encodeURIComponent(id), obj);
  recordAuditLog("position", id, prev || null, obj);
  store.emit("anyang:changed");
  return obj;
}

export function addCustomCrosswalk(cw) {
  if (isCurrentUserBlocked()) return;
  const enriched = { ...cw, by: getClientIdentity() };
  const list = loadCustomCrosswalks();
  list.push(enriched);
  try { localStorage.setItem(LS_KEYS.custom, JSON.stringify(list)); } catch {}
  if (!fbState.custom) fbState.custom = {};
  fbState.custom[enriched.id] = enriched;
  fbPut("custom/" + encodeURIComponent(enriched.id), enriched);
  recordAuditLog("custom", enriched.id, null, enriched);
  store.allCrosswalks = store.baseCrosswalks.concat(list);
  store.emit("anyang:changed");
  store.emit("datasets:updated");
}

export function isMyCustomCrosswalk(cw) {
  if (!cw || !cw.custom) return false;
  if (!cw.by || !cw.by.deviceId) return true;
  return cw.by.deviceId === getDeviceId();
}

export function deleteMyCustomCrosswalk(id) {
  if (isCurrentUserBlocked()) return false;
  const sid = String(id);
  const list = loadCustomCrosswalks();
  const target = list.find(c => String(c.id) === sid) || fbState.custom?.[sid] || null;
  if (!target || !isMyCustomCrosswalk(target)) return false;

  const nextList = list.filter(c => String(c.id) !== sid);
  try { localStorage.setItem(LS_KEYS.custom, JSON.stringify(nextList)); } catch {}
  if (fbState.custom) delete fbState.custom[sid];
  fbDelete("custom/" + encodeURIComponent(sid));
  fbDelete("anchors/" + encodeURIComponent(sid));
  fbDelete("cfgs/" + encodeURIComponent(sid));
  fbDelete("positions/" + encodeURIComponent(sid));
  fbDelete("tod/" + encodeURIComponent(sid));
  recordAuditLog("delete_custom", sid, target, null);

  store.allCrosswalks = store.baseCrosswalks.concat(nextList);
  store.emit("anyang:changed");
  store.emit("datasets:updated");
  return true;
}

export function getManualStateForCw(cw, now = Date.now()) {
  const curSlot = getTodSlot(now);
  const todAll = loadTodAll();
  const slotRec = (todAll[cw.id] && typeof todAll[cw.id] === "object") ? todAll[cw.id][curSlot] : null;
  return computeManualState(
    {
      baseCfg: loadCfg(cw.id),
      baseAnchor: loadAnchor(cw.id),
      slotRec,
    },
    now
  );
}

const LS_VOTED_PREFIX = "sig_v2_voted_";

export function getSignalFeedback(manualId) {
  const rec = (fbState.feedback && fbState.feedback[manualId]) || readLS("sig_v2_fb_" + manualId, null) || {};
  let myVote = null;
  try { myVote = localStorage.getItem(LS_VOTED_PREFIX + manualId); } catch {}
  return {
    ok: Number(rec.ok) || 0,
    bad: Number(rec.bad) || 0,
    myVote,
  };
}

export function submitSignalFeedback(manualId, vote) {
  if (isCurrentUserBlocked()) return getSignalFeedback(manualId);
  const cur = getSignalFeedback(manualId);
  if (cur.myVote === vote) return cur;
  const next = {
    ok: cur.ok + (vote === "ok" ? 1 : 0) - (cur.myVote === "ok" ? 1 : 0),
    bad: cur.bad + (vote === "bad" ? 1 : 0) - (cur.myVote === "bad" ? 1 : 0),
    at: Date.now(),
  };
  next.ok = Math.max(0, next.ok);
  next.bad = Math.max(0, next.bad);
  if (!fbState.feedback) fbState.feedback = {};
  fbState.feedback[manualId] = next;
  try {
    localStorage.setItem("sig_v2_fb_" + manualId, JSON.stringify(next));
    localStorage.setItem(LS_VOTED_PREFIX + manualId, vote);
  } catch {}
  fbPut("feedback/" + encodeURIComponent(manualId), next);
  recordAuditLog("feedback", manualId, null, { vote });
  store.emit("anyang:changed");
  return { ...next, myVote: vote };
}

const LS_MISSING_PREFIX = "sig_v2_missing_";

export function getMissingReportCount(id) {
  const rec = (fbState.missing_reports && fbState.missing_reports[id]) || readLS("sig_v2_mr_" + id, null);
  return Number(rec && rec.count) || 0;
}

export function submitMissingReport(id) {
  if (isCurrentUserBlocked()) return getMissingReportCount(id);
  const key = String(id);
  try {
    if (localStorage.getItem(LS_MISSING_PREFIX + key)) {
      return getMissingReportCount(key);
    }
  } catch {}
  const nextCount = getMissingReportCount(key) + 1;
  const next = { count: nextCount, at: Date.now() };
  if (!fbState.missing_reports) fbState.missing_reports = {};
  fbState.missing_reports[key] = next;
  try {
    localStorage.setItem("sig_v2_mr_" + key, JSON.stringify(next));
    localStorage.setItem(LS_MISSING_PREFIX + key, "1");
  } catch {}
  fbPut("missing_reports/" + encodeURIComponent(key), next);
  recordAuditLog("missing_report", key, null, { count: nextCount });
  store.emit("anyang:changed");
  return nextCount;
}

// ===== Firebase Mirror & Live SSE =====

function applyFbMirror() {
  if (fbState.groups && typeof fbState.groups === "object") {
    try { localStorage.setItem(LS_KEYS.groups, JSON.stringify(fbState.groups)); } catch {}
  }
  if (fbState.tod && typeof fbState.tod === "object") {
    try { localStorage.setItem(LS_KEYS.tod, JSON.stringify(fbState.tod)); } catch {}
  }
  if (fbState.anchors && typeof fbState.anchors === "object") {
    Object.entries(fbState.anchors).forEach(([id, v]) => {
      if (v && typeof v.ts === "number") {
        try { localStorage.setItem(anchorKey(id), JSON.stringify(v)); } catch {}
      }
    });
  }
  if (fbState.cfgs && typeof fbState.cfgs === "object") {
    Object.entries(fbState.cfgs).forEach(([id, v]) => {
      if (v && v.red >= 10 && v.green >= 5) {
        try { localStorage.setItem(cfgKey(id), JSON.stringify(v)); } catch {}
      }
    });
  }
  if (fbState.positions && typeof fbState.positions === "object") {
    Object.entries(fbState.positions).forEach(([id, v]) => {
      if (v && typeof v.lat === "number" && typeof v.lon === "number") {
        try { localStorage.setItem(posKey(id), JSON.stringify(v)); } catch {}
      }
    });
  }
  if (fbState.custom && typeof fbState.custom === "object") {
    const cList = Object.values(fbState.custom).filter(v => v && v.id);
    try { localStorage.setItem(LS_KEYS.custom, JSON.stringify(cList)); } catch {}
    if (store.baseCrosswalks.length) {
      store.allCrosswalks = store.baseCrosswalks.concat(cList);
      store.emit("datasets:updated");
    }
  }
  store.emit("anyang:changed");
}

function removeMirroredKey(section, id) {
  try {
    if (section === "anchors") localStorage.removeItem(anchorKey(id));
    else if (section === "cfgs") localStorage.removeItem(cfgKey(id));
    else if (section === "positions") localStorage.removeItem(posKey(id));
  } catch {}
}

function setConnected(ok) {
  if (store.fbConnected !== ok) {
    store.fbConnected = ok;
    store.emit("fb:status", ok);
  }
}

export function startFirebaseSync() {
  if (!visitorStarted) {
    visitorStarted = true;
    recordVisitorPresence(true);
    clearInterval(visitorHeartbeatTimer);
    visitorHeartbeatTimer = setInterval(() => {
      if (!document.hidden) recordVisitorPresence(false);
    }, 45000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) recordVisitorPresence(false);
    });
  }
  fetch(FB_STATE_BASE + ".json")
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (data && typeof data === "object") {
        fbState = {
          anchors: {},
          cfgs: {},
          positions: {},
          custom: {},
          hidden: {},
          admin_hidden: {},
          feedback: {},
          missing_reports: {},
          audit_logs: {},
          blocked_devices: {},
          blocked_ips: {},
          visitors: {},
          groups: {},
          tod: {},
          ...data,
        };
        applyFbMirror();
      }
      setConnected(true);
    })
    .catch(() => setConnected(false));

  if (eventSource) {
    try { eventSource.close(); } catch {}
  }
  try {
    eventSource = new EventSource(FB_STATE_BASE + ".json");
    const handleMsg = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (!msg || msg.data === undefined) return;
        setConnected(true);
        if (msg.path === "/") {
          fbState = { anchors: {}, cfgs: {}, positions: {}, custom: {}, hidden: {}, groups: {}, tod: {}, visitors: {}, ...(msg.data || {}) };
          applyFbMirror();
          return;
        }
        const parts = msg.path.split("/").filter(Boolean);
        // Live cross-device sync for learned_cycles/{region}/{id}/{slot}
        if (parts[0] === "learned_cycles") {
          const curSlot = getTodSlot();
          if (parts.length === 4 && parts[3] === curSlot && msg.data && msg.data.dirs) {
            const key = parts[1] + ":" + parts[2];
            store.learnedMem[key] = msg.data;
            persistLearnedToLocal();
            store.emit(parts[1] + ":updated", { id: parts[2], fromLearned: true });
          } else if (parts.length === 3 && msg.data && msg.data[curSlot] && msg.data[curSlot].dirs) {
            const key = parts[1] + ":" + parts[2];
            store.learnedMem[key] = msg.data[curSlot];
            persistLearnedToLocal();
            store.emit(parts[1] + ":updated", { id: parts[2], fromLearned: true });
          }
          return;
        }
        if (parts[0] === "state") return;

        if (parts.length === 1) {
          fbState[parts[0]] = msg.data || {};
          applyFbMirror();
        } else if (parts.length === 2) {
          if (!fbState[parts[0]]) fbState[parts[0]] = {};
          if (msg.data === null) {
            delete fbState[parts[0]][parts[1]];
            removeMirroredKey(parts[0], parts[1]);
          } else {
            fbState[parts[0]][parts[1]] = msg.data;
          }
          applyFbMirror();
        } else if (parts.length === 3) {
          if (!fbState[parts[0]]) fbState[parts[0]] = {};
          if (!fbState[parts[0]][parts[1]]) fbState[parts[0]][parts[1]] = {};
          if (msg.data === null) delete fbState[parts[0]][parts[1]][parts[2]];
          else fbState[parts[0]][parts[1]][parts[2]] = msg.data;
          applyFbMirror();
        }
      } catch {}
    };
    eventSource.addEventListener("put", handleMsg);
    eventSource.addEventListener("patch", handleMsg);
    eventSource.onerror = () => setConnected(false);
  } catch {
    setConnected(false);
  }
}

// ===== Learned Cycles (Clean path + Legacy /state/state/ read fallback + localStorage cache) =====

const LS_LEARNED_CACHE = "sig_v2_learned_cache";
let seoulPreloadPromise = null;

function hydrateLearnedFromLocal() {
  const cached = readLS(LS_LEARNED_CACHE, null);
  if (!cached || typeof cached !== "object") return;
  const slot = getTodSlot();
  const now = Date.now();
  for (const [k, rec] of Object.entries(cached)) {
    if (rec && rec.slot === slot && rec.dirs && (now - (rec.at || 0)) < LEARNED_TTL_MS) {
      if (!store.learnedMem[k] || (rec.at || 0) > (store.learnedMem[k].at || 0)) {
        store.learnedMem[k] = rec;
      }
    }
  }
}

function persistLearnedToLocal() {
  try {
    const slot = getTodSlot();
    const now = Date.now();
    const pruned = {};
    for (const [k, rec] of Object.entries(store.learnedMem)) {
      if (rec && rec.slot === slot && rec.dirs && (now - (rec.at || 0)) < LEARNED_TTL_MS) {
        pruned[k] = rec;
      }
    }
    localStorage.setItem(LS_LEARNED_CACHE, JSON.stringify(pruned));
  } catch {}
}

// Hydrate immediately at module import so page reloads have zero-latency access to learned signals!
hydrateLearnedFromLocal();

function learnedUrl(region, id, slot) {
  return FB_STATE_BASE + "/learned_cycles/" + encodeURIComponent(region) + "/" + encodeURIComponent(id) + "/" + slot + ".json";
}

function legacyLearnedUrl(region, id, slot) {
  return FB_STATE_BASE + "/state/learned_cycles/" + encodeURIComponent(region) + "/" + encodeURIComponent(id) + "/" + slot + ".json";
}

export function saveLearnedSnapshot(region, id, dirMap) {
  const now = Date.now();
  const slot = getTodSlot(now);
  const key = region + ":" + id;
  const prev = store.learnedMem[key];
  const { snapshot, changed } = updateLearnedSnapshot(prev, dirMap, now, slot);
  store.learnedMem[key] = snapshot;
  persistLearnedToLocal();
  if (changed) {
    fetch(learnedUrl(region, id, slot), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snapshot),
    }).catch(() => {});
  }
}

export async function loadLearnedSnapshot(region, id) {
  const key = region + ":" + id;
  const slot = getTodSlot();
  const mem = store.learnedMem[key];
  if (mem && mem.slot === slot && (Date.now() - mem.at) < LEARNED_TTL_MS) return mem;

  for (const url of [learnedUrl(region, id, slot), legacyLearnedUrl(region, id, slot)]) {
    try {
      const r = await fetch(url);
      if (!r.ok) continue;
      const data = await r.json();
      if (data && data.slot === slot && data.dirs) {
        store.learnedMem[key] = data;
        persistLearnedToLocal();
        return data;
      }
    } catch {}
  }
  return null;
}

export function preloadAllLearnedSeoul() {
  if (seoulPreloadPromise) return seoulPreloadPromise;
  const slot = getTodSlot();
  const urls = [
    FB_STATE_BASE + "/learned_cycles/seoul.json",
    FB_STATE_BASE + "/state/learned_cycles/seoul.json",
  ];
  seoulPreloadPromise = (async () => {
    try {
      const results = await Promise.allSettled(
        urls.map(u => fetch(u).then(r => (r.ok ? r.json() : null)).catch(() => null))
      );
      let cnt = 0;
      for (const res of results) {
        const tree = res.status === "fulfilled" ? res.value : null;
        if (!tree || typeof tree !== "object") continue;
        for (const [id, bySlot] of Object.entries(tree)) {
          const rec = bySlot && bySlot[slot];
          if (!rec || !rec.dirs) continue;
          const key = "seoul:" + id;
          const existing = store.learnedMem[key];
          if (!existing || (rec.at || 0) > (existing.at || 0)) {
            store.learnedMem[key] = rec;
            cnt++;
          }
        }
      }
      seoulLearnedPreloaded = true;
      if (cnt > 0) {
        persistLearnedToLocal();
        store.emit("seoul:updated");
      }
    } catch {
      seoulLearnedPreloaded = true;
    }
  })();
  return seoulPreloadPromise;
}

export function isSeoulLearnedPreloaded() {
  return seoulLearnedPreloaded;
}
