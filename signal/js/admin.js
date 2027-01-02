import { DATA_URLS, FB_STATE_BASE, LEARNED_TTL_MS, SIGNAL_RELAY, TOD_LABELS } from "./config.js";
import {
  comparePredictedVsLive,
  extractSeoulDirMap,
  fmtAgeSec,
  getTodSlot,
  hasFullLearnedCycle,
  updateLearnedSnapshot,
} from "./signal-engine.js";

const LS_ADMIN_API_KEY = "sig_admin_fb_api_key";
const LS_ADMIN_SESSION = "sig_admin_fb_session";

let session = loadSession();
let apiKey = loadApiKey();
let fbState = {};
let catalogById = new Map();
let seoulTotalCount = 2758;
let ulsanTotalCount = 402;
const SECTIONS = {
  inbox: {
    title: "제보함 관리",
    desc: "사용자 제보, 해결 완료 내역, 전역 숨김 신호등을 관리합니다",
    subtabs: [
      { tab: "reports", filter: "all", label: "처리 대기" },
      { tab: "reports", filter: "resolved", label: "해결됨" },
      { tab: "hidden", filter: "all", label: "전역 숨김 목록" },
    ],
  },
  users: {
    title: "사용자 · 접속자",
    desc: "실시간 접속자부터 전체 방문자, 활동 이력, 별명 및 차단 관리를 수행합니다",
    subtabs: [
      { tab: "users", filter: "visitors", label: "접속자 (실시간/전체)" },
      { tab: "users", filter: "by_user", label: "활동 사용자" },
      { tab: "users", filter: "logs", label: "전체 활동 이력" },
      { tab: "users", filter: "blocked", label: "차단 목록" },
    ],
  },
  map: {
    title: "지도 관제",
    desc: "신고된 신호, 사용자 활동, 직접 등록, 학습 위치를 지도로 한눈에 확인합니다",
    subtabs: [],
  },
  customs: {
    title: "직접 등록 · 수동",
    desc: "사용자가 직접 등록한 횡단보도와 수동 측정 시간 설정을 관리합니다",
    subtabs: [
      { tab: "custom", filter: "all", label: "직접 등록 신호등" },
      { tab: "manual", filter: "all", label: "수동 시간 설정" },
    ],
  },
  learning: {
    title: "학습 · API 관제",
    desc: "서울·울산 자동 학습 진행률, 예측 정확도 검증 방법, 일일 API 여유량을 관리합니다",
    subtabs: [
      { tab: "learning", filter: "verify", label: "자동 검증 · 커버리지" },
      { tab: "learning", filter: "all", label: "교차로별 학습 현황" },
    ],
  },
};

let activeSection = "inbox";
let activeTab = "reports";
let activeFilter = "all";
let selectedUserFilter = "";
let searchQuery = "";
let armedActionKey = null;
let armedTimer = null;
let toastTimer = null;

// Ops Map state
let opsMap = null;
let opsOverlays = [];
let selectedMapPin = null;

const aliasModal = document.getElementById("aliasModal");
const aliasForm = document.getElementById("aliasForm");
const aliasDevId = document.getElementById("aliasDevId");
const aliasDevInfo = document.getElementById("aliasDevInfo");
const aliasInput = document.getElementById("aliasInput");

const loginSection = document.getElementById("loginSection");
const dashSection = document.getElementById("dashSection");
const ahUserBox = document.getElementById("ahUserBox");
const ahUserInfo = document.getElementById("ahUserInfo");
const ahOnlineCount = document.getElementById("ahOnlineCount");
const ahApiStatus = document.getElementById("ahApiStatus");
const loginForm = document.getElementById("loginForm");
const loginError = document.getElementById("loginError");
const inpApiKey = document.getElementById("inpApiKey");
const inpEmail = document.getElementById("inpEmail");
const inpPassword = document.getElementById("inpPassword");
const statsGrid = document.getElementById("statsGrid");
const wsTitle = document.getElementById("wsTitle");
const wsDesc = document.getElementById("wsDesc");
const subtabBar = document.getElementById("subtabBar");
const navBadgeInbox = document.getElementById("navBadgeInbox");
const navBadgeUsers = document.getElementById("navBadgeUsers");
const navBadgeCustoms = document.getElementById("navBadgeCustoms");
const navBadgeLearning = document.getElementById("navBadgeLearning");
const tabContent = document.getElementById("tabContent");
const admSearch = document.getElementById("admSearch");
const admFilterChips = document.getElementById("admFilterChips");
const admBulkActions = document.getElementById("admBulkActions");
const mapViewWrap = document.getElementById("mapViewWrap");
const opsMapEl = document.getElementById("opsMap");
const opsMapSelected = document.getElementById("opsMapSelected");
const admToast = document.getElementById("admToast");

const editModal = document.getElementById("editModal");
const editForm = document.getElementById("editForm");
const editId = document.getElementById("editId");
const editName = document.getElementById("editName");
const editDong = document.getElementById("editDong");
const editType = document.getElementById("editType");
const editLat = document.getElementById("editLat");
const editLon = document.getElementById("editLon");

const rulesModal = document.getElementById("rulesModal");
const rulesUidText = document.getElementById("rulesUidText");
const rulesPreview = document.getElementById("rulesPreview");

function showToast(msg) {
  admToast.textContent = msg;
  admToast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => admToast.classList.remove("show"), 2600);
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDate(ts, withSec = false) {
  if (!ts) return "—";
  const d = new Date(ts);
  const hm = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  const sec = withSec ? (":" + String(d.getSeconds()).padStart(2, "0")) : "";
  return (d.getMonth() + 1) + "/" + d.getDate() + " " + hm + sec;
}

function userGroupKey(deviceId, ip) {
  if (ip) return "ip:" + String(ip);
  return "dev:" + String(deviceId || "unknown");
}

function matchesSelectedUser(deviceId, ip) {
  if (!selectedUserFilter) return true;
  if (selectedUserFilter.startsWith("ip:")) {
    return !!(ip && ("ip:" + ip) === selectedUserFilter);
  }
  if (selectedUserFilter.startsWith("dev:")) {
    return ("dev:" + (deviceId || "unknown")) === selectedUserFilter;
  }
  return deviceId === selectedUserFilter;
}

function loadApiKey() {
  try { return localStorage.getItem(LS_ADMIN_API_KEY) || ""; } catch { return ""; }
}

function saveApiKey(k) {
  apiKey = k;
  try { localStorage.setItem(LS_ADMIN_API_KEY, k); } catch {}
}

function loadSession() {
  try {
    const raw = localStorage.getItem(LS_ADMIN_SESSION);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(s) {
  session = s;
  try {
    if (s) localStorage.setItem(LS_ADMIN_SESSION, JSON.stringify(s));
    else localStorage.removeItem(LS_ADMIN_SESSION);
  } catch {}
}

async function signInWithPassword(key, email, password) {
  const r = await fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(key),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message || "로그인에 실패했습니다");
  return {
    idToken: j.idToken,
    refreshToken: j.refreshToken,
    uid: j.localId,
    email: j.email,
    expiresAt: Date.now() + (Number(j.expiresIn || 3600) - 60) * 1000,
  };
}

async function ensureFreshToken() {
  if (!session) throw new Error("로그인이 필요합니다");
  if (Date.now() < session.expiresAt) return session.idToken;
  if (!session.refreshToken || !apiKey) {
    saveSession(null);
    syncAuthUI();
    throw new Error("세션이 만료되었습니다. 다시 로그인해 주세요");
  }
  const r = await fetch(
    "https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(apiKey),
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(session.refreshToken),
    }
  );
  const j = await r.json();
  if (!r.ok) {
    saveSession(null);
    syncAuthUI();
    throw new Error("토큰 갱신 실패. 다시 로그인해 주세요");
  }
  saveSession({
    ...session,
    idToken: j.id_token,
    refreshToken: j.refresh_token,
    expiresAt: Date.now() + (Number(j.expires_in || 3600) - 60) * 1000,
  });
  return session.idToken;
}

async function adminWrite(path, method, body) {
  const token = await ensureFreshToken();
  const url = FB_STATE_BASE + "/" + path + ".json?auth=" + encodeURIComponent(token);
  const r = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    const errText = await r.text().catch(() => "");
    if (r.status === 401 || r.status === 403) {
      throw new Error("권한 거부됨: Firebase 규칙의 관리자 UID와 현재 UID가 일치하는지 확인하세요");
    }
    throw new Error("HTTP " + r.status + " " + errText);
  }
  return r.json().catch(() => null);
}

async function checkRelayStatus() {
  try {
    const [health, seoul] = await Promise.all([
      fetch(SIGNAL_RELAY + "/health").then(r => r.ok),
      fetch(SIGNAL_RELAY + "/seoul?itstId=1025").then(r => r.status).catch(() => 0),
    ]);
    if (!health) {
      ahApiStatus.textContent = "중계 워커 응답 없음";
      return;
    }
    ahApiStatus.textContent = seoul === 200
      ? "중계 워커 정상 · 서울 API 정상"
      : seoul === 502
        ? "중계 워커 정상 · 서울 API 호출 제한(429)"
        : "중계 워커 정상";
  } catch {
    ahApiStatus.textContent = "상태 확인 실패";
  }
}

async function loadAllData() {
  checkRelayStatus();
  const [stateRes, anyangRes, seoulRes, ulsanRes] = await Promise.all([
    fetch(FB_STATE_BASE + ".json").then(r => (r.ok ? r.json() : {})).catch(() => ({})),
    fetch(DATA_URLS.anyang).then(r => (r.ok ? r.json() : [])).catch(() => []),
    fetch(DATA_URLS.seoul).then(r => (r.ok ? r.json() : [])).catch(() => []),
    fetch(DATA_URLS.ulsan).then(r => (r.ok ? r.json() : [])).catch(() => []),
  ]);

  fbState = stateRes && typeof stateRes === "object" ? stateRes : {};
  catalogById = new Map();

  for (const cw of (Array.isArray(anyangRes) ? anyangRes : [])) {
    if (cw && cw.id) catalogById.set(String(cw.id), { region: "안양", name: cw.name, sub: cw.dong || "", lat: cw.lat, lng: cw.lon });
  }
  const seoulArr = Array.isArray(seoulRes) ? seoulRes : [];
  if (seoulArr.length) seoulTotalCount = seoulArr.length;
  for (const ix of seoulArr) {
    if (ix && ix.id) {
      const rec = { region: "서울", name: ix.name || ("서울 " + ix.id), sub: "ID " + ix.id, lat: ix.lat, lng: ix.lng };
      catalogById.set(String(ix.id), rec);
      catalogById.set("seoul_" + ix.id, rec);
    }
  }
  const ulsanArr = Array.isArray(ulsanRes) ? ulsanRes : [];
  if (ulsanArr.length) ulsanTotalCount = ulsanArr.length;
  for (const ix of ulsanArr) {
    if (ix && ix.crsrdId) {
      const rec = { region: "울산", name: ix.crsrdNm || ("울산 " + ix.crsrdId), sub: "ID " + ix.crsrdId, lat: ix.lat, lng: ix.lng };
      catalogById.set(String(ix.crsrdId), rec);
      catalogById.set("ulsan_" + ix.crsrdId, rec);
    }
  }
  if (fbState.custom && typeof fbState.custom === "object") {
    for (const [id, cw] of Object.entries(fbState.custom)) {
      if (cw && cw.name) catalogById.set(String(id), { region: "직접등록", name: cw.name, sub: cw.dong || "", lat: cw.lat, lng: cw.lon });
    }
  }

  renderDashboard();
}

function resolveMeta(id) {
  return catalogById.get(String(id)) || { region: "미상", name: String(id), sub: "", lat: null, lng: null };
}

function mapLinkHtml(meta) {
  if (!meta.lat || !meta.lng) return "";
  return '<button type="button" class="adm-btn ghost" data-act="preview-map" data-id="' + escapeHtml(meta.lat + "," + meta.lng) + '" data-lat="' + escapeHtml(meta.lat) + '" data-lng="' + escapeHtml(meta.lng) + '" data-name="' + escapeHtml(meta.name || "") + '" data-sub="' + escapeHtml(meta.sub || meta.region || "") + '">지도 앱</button>';
}

function toggleInlineMiniMap(btn) {
  const itemEl = btn.closest(".adm-item");
  if (!itemEl) return;
  const existing = itemEl.querySelector(".adm-mini-map-wrap");
  if (existing) {
    existing.remove();
    btn.textContent = "지도 앱";
    return;
  }
  tabContent.querySelectorAll(".adm-mini-map-wrap").forEach(el => el.remove());
  tabContent.querySelectorAll('[data-act="preview-map"]').forEach(b => { b.textContent = "지도 앱"; });

  const lat = Number(btn.dataset.lat);
  const lng = Number(btn.dataset.lng);
  const name = btn.dataset.name || "신호등";
  const sub = btn.dataset.sub || "";
  if (Number.isNaN(lat) || Number.isNaN(lng)) return;

  btn.textContent = "지도 닫기";
  const fullUrl = "./?lat=" + encodeURIComponent(lat) + "&lng=" + encodeURIComponent(lng) + "&lv=3";
  const wrap = document.createElement("div");
  wrap.className = "adm-mini-map-wrap";
  const mapDomId = "miniMap_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  wrap.innerHTML =
    '<div class="adm-mini-map-head">' +
      '<div><strong>' + escapeHtml(name) + '</strong>' + (sub ? ' · ' + escapeHtml(sub) : '') + ' · <code>' + lat.toFixed(5) + ', ' + lng.toFixed(5) + '</code></div>' +
      '<div style="display:flex;gap:6px;">' +
        '<a href="' + fullUrl + '" target="_blank" rel="noopener" class="adm-btn ghost" style="padding:4px 8px;font-size:11px;text-decoration:none;">전체 지도 ↗</a>' +
        '<button type="button" class="adm-btn ghost" data-act="close-mini-map" data-id="close" style="padding:4px 8px;font-size:11px;">닫기</button>' +
      '</div>' +
    '</div>' +
    '<div id="' + mapDomId + '" class="adm-mini-map-canvas"></div>';
  itemEl.appendChild(wrap);

  if (window.kakao && window.kakao.maps) {
    window.kakao.maps.load(() => {
      const container = document.getElementById(mapDomId);
      if (!container) return;
      const pos = new window.kakao.maps.LatLng(lat, lng);
      const map = new window.kakao.maps.Map(container, { center: pos, level: 3 });
      new window.kakao.maps.Marker({ position: pos, map });
      new window.kakao.maps.CustomOverlay({
        position: pos,
        yAnchor: 2.3,
        content: '<div class="adm-mini-pin">' + escapeHtml(name) + '</div>',
        map,
      });
    });
  } else {
    const container = document.getElementById(mapDomId);
    if (container) container.innerHTML = '<div class="adm-empty" style="padding:24px;">카카오 지도를 불러오지 못했습니다.</div>';
  }
}

function armOrConfirm(key, fn) {
  if (armedActionKey === key) {
    armedActionKey = null;
    clearTimeout(armedTimer);
    fn();
    return;
  }
  armedActionKey = key;
  clearTimeout(armedTimer);
  armedTimer = setTimeout(() => {
    armedActionKey = null;
    renderTab();
  }, 3000);
  renderTab();
  showToast("한 번 더 누르면 실행됩니다");
}

function collectLearnedRecords(now = Date.now()) {
  const curSlot = getTodSlot(now);
  const sources = [
    fbState.learned_cycles || {},
    fbState.state?.learned_cycles || {},
  ];
  const byKey = new Map();

  for (const tree of sources) {
    for (const region of ["seoul", "ulsan"]) {
      const regionTree = tree[region];
      if (!regionTree || typeof regionTree !== "object") continue;
      for (const [id, bySlot] of Object.entries(regionTree)) {
        if (!bySlot || typeof bySlot !== "object") continue;
        // Prefer current slot, fallback to latest slot
        const entries = Object.entries(bySlot).filter(([, rec]) => rec && rec.dirs);
        if (!entries.length) continue;
        entries.sort((a, b) => (a[0] === curSlot ? -1 : b[0] === curSlot ? 1 : (b[1].at || 0) - (a[1].at || 0)));
        const [slot, rec] = entries[0];
        const k = region + ":" + id;
        const prev = byKey.get(k);
        if (prev && (prev.at || 0) >= (rec.at || 0)) continue;

        const dirVals = Object.values(rec.dirs || {});
        const fullDirs = dirVals.filter(d => d && d.greenSec >= 5 && d.redSec >= 5);
        const fresh = slot === curSlot && rec.at && (now - rec.at) < LEARNED_TTL_MS;
        const status = !fresh ? "expired" : (fullDirs.length > 0 ? "full" : "partial");
        byKey.set(k, {
          key: k,
          region,
          id,
          slot,
          at: rec.at || 0,
          status,
          dirCount: dirVals.length,
          fullCount: fullDirs.length,
          sampleCycle: fullDirs[0] ? ("초록 " + fullDirs[0].greenSec + "초 / 빨강 " + fullDirs[0].redSec + "초") : "전환 대기 중",
          meta: resolveMeta(region === "seoul" ? id : "ulsan_" + id),
        });
      }
    }
  }
  return Array.from(byKey.values());
}

function renderDashboard() {
  const missing = fbState.missing_reports || {};
  const feedback = fbState.feedback || {};
  const custom = fbState.custom || {};
  const adminHidden = fbState.admin_hidden || {};
  const visitors = fbState.visitors || {};
  const learned = collectLearnedRecords();
  const now = Date.now();
  const ONLINE_WINDOW_MS = 2 * 60 * 1000;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const todayStart = startOfDay.getTime();

  const customCount = Object.keys(custom).length;
  const hiddenCount = Object.keys(adminHidden).filter(k => adminHidden[k]).length;
  const learnFull = learned.filter(r => r.status === "full").length;

  const pendingInboxCount = new Set([...Object.keys(missing), ...Object.keys(feedback)]).size;
  const userGroups = new Map();
  for (const [devId, v] of Object.entries(visitors)) {
    if (!v) continue;
    const gk = userGroupKey(devId, v.ip);
    const prev = userGroups.get(gk) || { lastSeen: 0 };
    if ((v.lastSeen || 0) > prev.lastSeen) prev.lastSeen = v.lastSeen || 0;
    userGroups.set(gk, prev);
  }
  for (const log of Object.values(fbState.audit_logs || {})) {
    if (!log?.deviceId) continue;
    const gk = userGroupKey(log.deviceId, log.ip);
    if (!userGroups.has(gk)) userGroups.set(gk, { lastSeen: log.at || 0 });
  }
  for (const c of Object.values(custom)) {
    if (!c?.by?.deviceId) continue;
    const gk = userGroupKey(c.by.deviceId, c.by.ip);
    if (!userGroups.has(gk)) userGroups.set(gk, { lastSeen: 0 });
  }
  const groupVals = Array.from(userGroups.values());
  const onlineCount = groupVals.filter(v => v.lastSeen && (now - v.lastSeen) <= ONLINE_WINDOW_MS).length;
  const todayCount = groupVals.filter(v => v.lastSeen && v.lastSeen >= todayStart).length;
  const totalUserCount = userGroups.size;

  if (ahOnlineCount) ahOnlineCount.textContent = String(onlineCount);
  if (navBadgeInbox) navBadgeInbox.textContent = String(pendingInboxCount);
  if (navBadgeUsers) navBadgeUsers.textContent = onlineCount > 0 ? (onlineCount + "/" + totalUserCount) : String(totalUserCount);
  if (navBadgeCustoms) navBadgeCustoms.textContent = String(customCount);
  if (navBadgeLearning) navBadgeLearning.textContent = String(learnFull);

  statsGrid.innerHTML =
    '<div class="stat-card"><div class="stat-label">접속 중</div><div class="stat-val ok">' + onlineCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">오늘 접속</div><div class="stat-val">' + todayCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">누적 사용자</div><div class="stat-val">' + totalUserCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">대기 제보</div><div class="stat-val warn">' + pendingInboxCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">직접 등록</div><div class="stat-val">' + customCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">전역 숨김</div><div class="stat-val">' + hiddenCount + '</div></div>';

  renderSectionChrome();
  renderFilterChips();
  renderTab();
}

function renderSectionChrome() {
  const sec = SECTIONS[activeSection] || SECTIONS.inbox;
  if (wsTitle) wsTitle.textContent = sec.title;
  if (wsDesc) wsDesc.textContent = sec.desc;
  document.querySelectorAll(".ops-nav-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.section === activeSection);
  });
  if (!subtabBar) return;
  if (!sec.subtabs.length) {
    subtabBar.hidden = true;
    subtabBar.innerHTML = "";
    return;
  }
  subtabBar.hidden = false;
  subtabBar.innerHTML = sec.subtabs.map((st, idx) => {
    let isAct = st.tab === activeTab;
    if (isAct && st.tab === "reports") {
      isAct = st.filter === "resolved" ? activeFilter === "resolved" : activeFilter !== "resolved";
    } else if (isAct && st.tab === "users") {
      const visitorSubFilters = new Set(["visitors", "v_online", "v_today", "v_active", "v_browse", "v_blocked"]);
      isAct = st.filter === "visitors" ? visitorSubFilters.has(activeFilter) : activeFilter === st.filter;
    } else if (isAct && st.tab === "learning") {
      const verifyFilters = new Set(["verify", "verify_passed", "verify_drifted"]);
      isAct = st.filter === "verify" ? verifyFilters.has(activeFilter) : !verifyFilters.has(activeFilter);
    }
    return '<button type="button" class="subtab-btn' + (isAct ? " active" : "") + '" data-st-idx="' + idx + '">' + st.label + '</button>';
  }).join("");
}

function renderFilterChips() {
  let chips = [];
  if (activeTab === "reports" && activeFilter !== "resolved") {
    chips = [
      { k: "all", label: "전체" },
      { k: "urgent", label: "긴급 (2건 이상)" },
      { k: "missing", label: "없음 제보만" },
      { k: "bad", label: "틀려요만" },
    ];
  } else if (activeTab === "users" && ["visitors", "v_online", "v_today", "v_active", "v_browse", "v_blocked"].includes(activeFilter)) {
    chips = [
      { k: "visitors", label: "전체 접속자" },
      { k: "v_online", label: "접속 중만" },
      { k: "v_today", label: "오늘 접속" },
      { k: "v_active", label: "활동 있음" },
      { k: "v_browse", label: "단순 조회만" },
      { k: "v_blocked", label: "차단됨" },
    ];
  } else if (activeTab === "map") {
    chips = [
      { k: "reported", label: "신고된 신호만" },
      { k: "user_activity", label: selectedUserFilter ? "선택 사용자 활동" : "최근 사용자 활동" },
      { k: "custom", label: "직접 등록만" },
      { k: "hidden", label: "전역 숨김만" },
      { k: "learning", label: "학습 진행/완료" },
    ];
  } else if (activeTab === "learning") {
    if (["verify", "verify_passed", "verify_drifted"].includes(activeFilter)) {
      chips = [
        { k: "verify", label: "전체 검증" },
        { k: "verify_passed", label: "통과만 (±2초)" },
        { k: "verify_drifted", label: "오차 재보정만" },
      ];
    } else {
      chips = [
        { k: "all", label: "전체" },
        { k: "partial", label: "학습 중" },
        { k: "full", label: "완전 학습" },
        { k: "expired", label: "만료됨" },
      ];
    }
  } else if (activeTab === "custom") {
    chips = [
      { k: "all", label: "전체" },
      { k: "ped", label: "보행만" },
      { k: "car", label: "차량만" },
    ];
  }
  admFilterChips.innerHTML = chips.map(c =>
    '<button type="button" class="fchip' + (activeFilter === c.k ? " active" : "") + '" data-filter="' + c.k + '">' + c.label + '</button>'
  ).join("");
}

function matchesQuery(id, meta) {
  if (!searchQuery) return true;
  const q = searchQuery.toLowerCase();
  return String(id).toLowerCase().includes(q) ||
    (meta.name || "").toLowerCase().includes(q) ||
    (meta.sub || "").toLowerCase().includes(q) ||
    (meta.region || "").toLowerCase().includes(q);
}

function renderTab() {
  mapViewWrap.hidden = activeTab !== "map";
  tabContent.hidden = activeTab === "map";
  admBulkActions.innerHTML = "";

  if (activeTab === "reports") renderReportsTab();
  else if (activeTab === "users") renderUsersTab();
  else if (activeTab === "map") renderMapTab();
  else if (activeTab === "learning") renderLearningTab();
  else if (activeTab === "custom") renderCustomTab();
  else if (activeTab === "hidden") renderHiddenTab();
  else renderManualTab();
}

async function resolveReportItem(id, reason) {
  const m = fbState.missing_reports?.[id];
  const f = fbState.feedback?.[id];
  if (!m && !f) return;
  const meta = resolveMeta(id);
  const rec = {
    id: String(id),
    name: meta.name || String(id),
    region: meta.region || "미상",
    reason,
    missingCount: Number(m?.count) || 0,
    badCount: Number(f?.bad) || 0,
    okCount: Number(f?.ok) || 0,
    resolvedAt: Date.now(),
  };
  await Promise.all([
    adminWrite("resolved_reports/" + encodeURIComponent(id), "PUT", rec),
    m ? adminWrite("missing_reports/" + encodeURIComponent(id), "DELETE") : Promise.resolve(),
    f ? adminWrite("feedback/" + encodeURIComponent(id), "DELETE") : Promise.resolve(),
  ]);
  if (!fbState.resolved_reports) fbState.resolved_reports = {};
  fbState.resolved_reports[id] = rec;
  if (fbState.missing_reports) delete fbState.missing_reports[id];
  if (fbState.feedback) delete fbState.feedback[id];
}

function renderReportsTab() {
  if (activeFilter === "resolved") {
    const resolved = fbState.resolved_reports || {};
    const rRows = Object.entries(resolved)
      .filter(([, v]) => v && matchesQuery(v.id || "", { name: v.name, region: v.region, sub: "" }))
      .sort((a, b) => (b[1].resolvedAt || 0) - (a[1].resolvedAt || 0));

    if (!rRows.length) {
      tabContent.innerHTML = '<div class="adm-empty">해결된 신고 내역이 아직 없습니다.</div>';
      return;
    }

    tabContent.innerHTML = rRows.map(([id, r]) => (
      '<div class="adm-item">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge ok">해결됨</span>' +
            '<span class="adm-badge sky">' + escapeHtml(r.region || "미상") + '</span>' +
            '<span>' + escapeHtml(r.name || id) + '</span>' +
            '<span class="adm-badge">' + escapeHtml(r.reason || "처리 완료") + '</span>' +
          '</div>' +
          '<div class="adm-item-sub">ID: ' + escapeHtml(id) +
            (r.missingCount ? ' · 없음 ' + r.missingCount + '건' : '') +
            (r.badCount ? ' · 틀려요 ' + r.badCount : '') +
            ' · 처리 ' + fmtDate(r.resolvedAt) +
          '</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          '<button type="button" class="adm-btn ghost" data-act="del-resolved" data-id="' + escapeHtml(id) + '">기록 지우기</button>' +
        '</div>' +
      '</div>'
    )).join("");
    return;
  }

  const missing = fbState.missing_reports || {};
  const feedback = fbState.feedback || {};
  const adminHidden = fbState.admin_hidden || {};

  const ids = new Set([...Object.keys(missing), ...Object.keys(feedback)]);
  const rows = [];
  const urgentUnhiddenIds = [];
  for (const id of ids) {
    const m = missing[id] || null;
    const f = feedback[id] || null;
    const mCnt = Number(m?.count) || 0;
    const badCnt = Number(f?.bad) || 0;
    const okCnt = Number(f?.ok) || 0;
    if (!mCnt && !badCnt && !okCnt) continue;
    if (mCnt >= 2 && !adminHidden[id]) urgentUnhiddenIds.push(id);
    if (activeFilter === "urgent" && mCnt < 2 && badCnt < 2) continue;
    if (activeFilter === "missing" && mCnt === 0) continue;
    if (activeFilter === "bad" && badCnt === 0) continue;
    const meta = resolveMeta(id);
    if (!matchesQuery(id, meta)) continue;
    rows.push({
      id,
      meta,
      mCnt,
      badCnt,
      okCnt,
      at: Math.max(m?.at || 0, f?.at || 0),
      isHidden: !!adminHidden[id],
      urgent: mCnt >= 2 || badCnt >= 2,
    });
  }
  rows.sort((a, b) => (b.mCnt * 3 + b.badCnt * 2 - a.mCnt * 3 - a.badCnt * 2) || (b.at - a.at));

  if (urgentUnhiddenIds.length) {
    const isArmed = armedActionKey === "bulk-hide-urgent";
    admBulkActions.innerHTML =
      '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "warn") + '" id="btnBulkHideUrgent">' +
        (isArmed ? "확인: " + urgentUnhiddenIds.length + "건 일괄 숨김" : "2건+ 없음 제보 " + urgentUnhiddenIds.length + "건 일괄 숨김") +
      '</button>';
    document.getElementById("btnBulkHideUrgent")?.addEventListener("click", () => {
      armOrConfirm("bulk-hide-urgent", async () => {
        try {
          await Promise.all(urgentUnhiddenIds.map(id => adminWrite("admin_hidden/" + encodeURIComponent(id), "PUT", true)));
          if (!fbState.admin_hidden) fbState.admin_hidden = {};
          urgentUnhiddenIds.forEach(id => { fbState.admin_hidden[id] = true; });
          showToast(urgentUnhiddenIds.length + "건을 전역 숨김 처리했습니다");
          renderDashboard();
        } catch (err) {
          showToast(err.message || "일괄 처리 실패");
        }
      });
    });
  }

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">조건에 맞는 신고·제보 내역이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => {
    const clearKey = "clear:" + r.id;
    const isArmed = armedActionKey === clearKey;
    const isCustom = !!fbState.custom?.[r.id];
    const delKey = "del:" + r.id;
    const isDelArmed = armedActionKey === delKey;
    return (
      '<div class="adm-item' + (r.urgent ? " urgent" : "") + '">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge sky">' + escapeHtml(r.meta.region) + '</span>' +
            '<span>' + escapeHtml(r.meta.name) + '</span>' +
            (r.mCnt > 0 ? '<span class="adm-badge warn">없음 제보 ' + r.mCnt + '건</span>' : '') +
            (r.badCnt > 0 ? '<span class="adm-badge danger">틀려요 ' + r.badCnt + '</span>' : '') +
            (r.okCnt > 0 ? '<span class="adm-badge ok">맞아요 ' + r.okCnt + '</span>' : '') +
            (r.isHidden ? '<span class="adm-badge danger">전역 숨김됨</span>' : '') +
          '</div>' +
          '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + (r.meta.sub ? ' · ' + escapeHtml(r.meta.sub) : '') + ' · 최근 ' + fmtDate(r.at) + '</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          mapLinkHtml(r.meta) +
          (!r.isHidden
            ? '<button type="button" class="adm-btn warn" data-act="hide" data-id="' + escapeHtml(r.id) + '">전역 숨김</button>'
            : '<button type="button" class="adm-btn" data-act="unhide" data-id="' + escapeHtml(r.id) + '">숨김 해제</button>') +
          (isCustom
            ? '<button type="button" class="adm-btn ' + (isDelArmed ? "armed" : "danger") + '" data-act="del-custom" data-id="' + escapeHtml(r.id) + '">' +
                (isDelArmed ? "확인: 영구 삭제" : "영구 삭제") +
              '</button>'
            : '') +
          '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "danger") + '" data-act="clear-report" data-id="' + escapeHtml(r.id) + '">' +
            (isArmed ? "확인: 초기화" : "신고 초기화") +
          '</button>' +
        '</div>' +
      '</div>'
    );
  }).join("");
}

function clearOpsMapOverlays() {
  for (const ov of opsOverlays) ov.setMap(null);
  opsOverlays = [];
}

function renderMapSelectedCard() {
  if (!selectedMapPin) {
    opsMapSelected.hidden = true;
    return;
  }
  const p = selectedMapPin;
  const adminHidden = fbState.admin_hidden || {};
  const isHidden = !!adminHidden[p.id];
  opsMapSelected.hidden = false;
  opsMapSelected.innerHTML =
    '<div class="adm-item" style="border:0;padding:0;background:transparent;">' +
      '<div class="adm-item-main">' +
        '<div class="adm-item-title">' +
          '<span class="adm-badge sky">' + escapeHtml(p.meta.region) + '</span>' +
          '<span>' + escapeHtml(p.meta.name) + '</span>' +
          '<span class="adm-badge">' + escapeHtml(p.label) + '</span>' +
        '</div>' +
        '<div class="adm-item-sub">ID: ' + escapeHtml(p.id) + (p.sub ? ' · ' + escapeHtml(p.sub) : '') + '</div>' +
      '</div>' +
      '<div class="adm-item-actions">' +
        mapLinkHtml(p.meta) +
        (fbState.custom?.[p.id] ? '<button type="button" class="adm-btn" id="mapEditCustomBtn">수정</button>' : '') +
        (fbState.custom?.[p.id] ? '<button type="button" class="adm-btn danger" id="mapDelCustomBtn">영구 삭제</button>' : '') +
        (!isHidden
          ? '<button type="button" class="adm-btn warn" id="mapHideBtn">전역 숨김</button>'
          : '<button type="button" class="adm-btn primary" id="mapUnhideBtn">숨김 해제</button>') +
        ((fbState.missing_reports?.[p.id] || fbState.feedback?.[p.id])
          ? '<button type="button" class="adm-btn danger" id="mapClearRepBtn">신고 초기화</button>'
          : '') +
      '</div>' +
    '</div>';

  opsMapSelected.querySelector("#mapEditCustomBtn")?.addEventListener("click", () => openEditModal(p.id));
  opsMapSelected.querySelector("#mapDelCustomBtn")?.addEventListener("click", async () => {
    await Promise.all([
      adminWrite("custom/" + encodeURIComponent(p.id), "DELETE"),
      adminWrite("anchors/" + encodeURIComponent(p.id), "DELETE"),
      adminWrite("cfgs/" + encodeURIComponent(p.id), "DELETE"),
      adminWrite("positions/" + encodeURIComponent(p.id), "DELETE"),
    ]);
    if (fbState.custom) delete fbState.custom[p.id];
    if (fbState.anchors) delete fbState.anchors[p.id];
    if (fbState.cfgs) delete fbState.cfgs[p.id];
    selectedMapPin = null;
    showToast("직접 등록 신호등을 영구 삭제했습니다");
    renderDashboard();
  });
  opsMapSelected.querySelector("#mapHideBtn")?.addEventListener("click", async () => {
    await adminWrite("admin_hidden/" + encodeURIComponent(p.id), "PUT", true);
    if (!fbState.admin_hidden) fbState.admin_hidden = {};
    fbState.admin_hidden[p.id] = true;
    showToast("전역 숨김 처리했습니다");
    renderDashboard();
  });
  opsMapSelected.querySelector("#mapUnhideBtn")?.addEventListener("click", async () => {
    await adminWrite("admin_hidden/" + encodeURIComponent(p.id), "DELETE");
    if (fbState.admin_hidden) delete fbState.admin_hidden[p.id];
    showToast("전역 숨김을 해제했습니다");
    renderDashboard();
  });
  opsMapSelected.querySelector("#mapClearRepBtn")?.addEventListener("click", async () => {
    await Promise.all([
      adminWrite("missing_reports/" + encodeURIComponent(p.id), "DELETE"),
      adminWrite("feedback/" + encodeURIComponent(p.id), "DELETE"),
    ]);
    if (fbState.missing_reports) delete fbState.missing_reports[p.id];
    if (fbState.feedback) delete fbState.feedback[p.id];
    selectedMapPin = null;
    showToast("신고 내역을 초기화했습니다");
    renderDashboard();
  });
}

function buildMapPins() {
  const layer = activeFilter || "reported";
  const pins = [];

  if (layer === "reported") {
    const missing = fbState.missing_reports || {};
    const feedback = fbState.feedback || {};
    const ids = new Set([...Object.keys(missing), ...Object.keys(feedback)]);
    for (const id of ids) {
      const mCnt = Number(missing[id]?.count) || 0;
      const badCnt = Number(feedback[id]?.bad) || 0;
      if (!mCnt && !badCnt) continue;
      const meta = resolveMeta(id);
      if (!meta.lat || !meta.lng || !matchesQuery(id, meta)) continue;
      const parts = [];
      if (mCnt) parts.push("없음 " + mCnt);
      if (badCnt) parts.push("틀림 " + badCnt);
      pins.push({
        id,
        meta,
        cls: badCnt >= mCnt ? "report" : "missing",
        label: parts.join(" · "),
        sub: meta.sub,
      });
    }
  } else if (layer === "custom") {
    for (const [id, cw] of Object.entries(fbState.custom || {})) {
      if (!cw || !cw.lat || !cw.lon) continue;
      const meta = resolveMeta(id);
      if (!matchesQuery(id, meta)) continue;
      pins.push({
        id,
        meta,
        cls: "custom",
        label: cw.signalType === "car" ? "직접(차량)" : "직접(보행)",
        sub: cw.dong || "",
      });
    }
  } else if (layer === "hidden") {
    for (const [id, val] of Object.entries(fbState.admin_hidden || {})) {
      if (!val) continue;
      const meta = resolveMeta(id);
      if (!meta.lat || !meta.lng || !matchesQuery(id, meta)) continue;
      pins.push({ id, meta, cls: "hidden-pin", label: "전역 숨김", sub: meta.sub });
    }
  } else if (layer === "user_activity") {
    const seen = new Set();
    const entries = Object.entries(fbState.audit_logs || {})
      .map(([, log]) => log)
      .filter(log => log && log.id && matchesSelectedUser(log.deviceId, log.ip))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    for (const log of entries) {
      if (seen.has(log.id)) continue;
      seen.add(log.id);
      const meta = resolveMeta(log.id);
      if (!meta.lat || !meta.lng || !matchesQuery(log.id, meta)) continue;
      const alias = getUserAlias(log.deviceId);
      pins.push({
        id: log.id,
        meta,
        cls: "custom",
        label: actionLabel(log.action) + (alias ? " · " + alias : ""),
        sub: (log.deviceLabel || "") + (log.ip ? " · IP " + log.ip : "") + " · " + fmtDate(log.at),
      });
    }
  } else if (layer === "learning") {
    const learned = collectLearnedRecords();
    for (const r of learned) {
      if (r.status === "expired") continue;
      if (!r.meta.lat || !r.meta.lng || !matchesQuery(r.id, r.meta)) continue;
      pins.push({
        id: r.id,
        meta: r.meta,
        cls: r.status === "full" ? "learn-full" : "learn-partial",
        label: r.status === "full" ? "완전학습" : "학습중",
        sub: r.sampleCycle,
      });
    }
  }
  return pins;
}

function drawOpsMapPins() {
  if (!opsMap || !window.kakao?.maps) return;
  clearOpsMapOverlays();
  const pins = buildMapPins();
  const bounds = new kakao.maps.LatLngBounds();

  for (const p of pins.slice(0, 300)) {
    const pos = new kakao.maps.LatLng(p.meta.lat, p.meta.lng);
    bounds.extend(pos);
    const el = document.createElement("button");
    el.type = "button";
    el.className = "ops-pin " + p.cls;
    el.textContent = p.meta.name.slice(0, 10) + " · " + p.label;
    el.addEventListener("click", () => {
      selectedMapPin = p;
      opsMap.panTo(pos);
      renderMapSelectedCard();
    });
    const ov = new kakao.maps.CustomOverlay({
      position: pos,
      content: el,
      xAnchor: 0.5,
      yAnchor: 1,
      zIndex: 10,
    });
    ov.setMap(opsMap);
    opsOverlays.push(ov);
  }

  if (pins.length > 0) {
    opsMap.setBounds(bounds);
  }
  admBulkActions.innerHTML = '<span class="adm-badge sky">표시 중: ' + pins.length + '곳</span>';
  renderMapSelectedCard();
}

function renderMapTab() {
  if (!window.kakao?.maps) {
    opsMapSelected.hidden = false;
    opsMapSelected.innerHTML = '<div class="adm-empty">카카오 지도 SDK를 불러오는 중이거나 사용할 수 없습니다.</div>';
    return;
  }
  if (!opsMap) {
    kakao.maps.load(() => {
      opsMap = new kakao.maps.Map(opsMapEl, {
        center: new kakao.maps.LatLng(37.48, 126.95),
        level: 7,
      });
      drawOpsMapPins();
    });
  } else {
    setTimeout(() => {
      opsMap.relayout();
      drawOpsMapPins();
    }, 30);
  }
}

let verifyBatchRunning = false;

function getKstDateStr(now = Date.now()) {
  const kst = new Date(now + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

async function runAdminSeoulVerifyBatch(limit = 10) {
  if (verifyBatchRunning) return;
  verifyBatchRunning = true;
  const btn = document.getElementById("btnRunVerifyNow");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "서울 API 학습·검증 실행 중…";
  }
  try {
    const now = Date.now();
    const day = getKstDateStr(now);
    const slot = getTodSlot(now);
    const quotaRec = fbState.auto_learn_quota?.[day] || { used: 0, exhausted: false };
    let dailyUsed = Number(quotaRec.used) || 0;
    const DAILY_LIMIT = 450;
    if (quotaRec.exhausted || dailyUsed >= DAILY_LIMIT) {
      showToast("오늘 자동 학습 일일 한도(450회)에 도달해 사용자 트래픽을 보호합니다");
      return;
    }

    const seoulLearnedMap = fbState.learned_cycles?.seoul || fbState.state?.learned_cycles?.seoul || {};
    const verifyItems = fbState.verify_reports?.items || {};
    const allSeoulIds = Array.from(catalogById.entries())
      .filter(([k, v]) => v && v.region === "서울" && !String(k).startsWith("seoul_"))
      .map(([k, v]) => ({ id: String(k), name: v.name }));

    const fullList = [];
    const continueList = [];
    const freshList = [];

    for (const ix of allSeoulIds) {
      const bySlot = seoulLearnedMap[ix.id] || {};
      const rec = bySlot[slot] || null;
      if (hasFullLearnedCycle(rec, now, LEARNED_TTL_MS)) {
        fullList.push({ ...ix, rec, lastV: verifyItems[ix.id]?.at || 0 });
      } else if (rec || Object.keys(bySlot).length) {
        continueList.push({ ...ix, rec, lastAt: rec?.at || 0 });
      } else {
        freshList.push({ ...ix, rec: null });
      }
    }

    fullList.sort((a, b) => a.lastV - b.lastV);
    continueList.sort((a, b) => b.lastAt - a.lastAt);

    const targets = [
      ...fullList.slice(0, Math.ceil(limit / 2)).map(x => ({ ...x, verify: true })),
      ...continueList.slice(0, limit).map(x => ({ ...x, verify: false })),
      ...freshList.slice(0, limit).map(x => ({ ...x, verify: false })),
    ].slice(0, limit);

    let runCalls = 0;
    let checked = 0;
    let passed = 0;
    let drifted = 0;
    let learnedUpdated = 0;
    let exhausted = false;

    for (const t of targets) {
      if (dailyUsed >= DAILY_LIMIT) break;
      runCalls++;
      dailyUsed++;
      const r = await fetch(SIGNAL_RELAY + "/seoul?itstId=" + encodeURIComponent(t.id));
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        if ((body?.status || r.status) === 429) {
          exhausted = true;
          break;
        }
        continue;
      }
      const arr = await r.json();
      const item = Array.isArray(arr) && arr.length ? arr[0] : null;
      if (!item) continue;
      const fetchNow = Date.now();
      const dirMap = extractSeoulDirMap(item, fetchNow);
      if (Object.keys(dirMap).length) {
        const { snapshot, changed } = updateLearnedSnapshot(t.rec, dirMap, fetchNow, slot);
        await adminWrite("learned_cycles/seoul/" + encodeURIComponent(t.id) + "/" + slot, "PUT", snapshot);
        if (changed) learnedUpdated++;
      }
      if (t.verify && t.rec) {
        const cmp = comparePredictedVsLive(t.rec, item, fetchNow);
        if (cmp.compared > 0) {
          checked++;
          if (cmp.status === "passed") passed++;
          else if (cmp.status === "drifted") drifted++;
          await adminWrite("verify_reports/items/" + encodeURIComponent(t.id), "PUT", {
            id: t.id,
            name: t.name || t.id,
            region: "seoul",
            slot,
            at: fetchNow,
            source: "admin",
            status: cmp.status,
            compared: cmp.compared,
            colorMatches: cmp.colorMatches,
            passedCount: cmp.passedCount,
            avgDiffSec: cmp.avgDiffSec,
            maxDiffSec: cmp.maxDiffSec,
            samples: cmp.samples,
          });
        }
      }
    }

    const endNow = Date.now();
    await adminWrite("auto_learn_quota/" + day, "PUT", {
      used: dailyUsed,
      exhausted,
      limit: DAILY_LIMIT,
      at: endNow,
    });
    await adminWrite("verify_reports/latest", "PUT", {
      at: endNow,
      slot,
      source: "admin",
      checked,
      passed,
      drifted,
      learnedUpdated,
      runCalls,
      dailyUsed,
      dailyLimit: DAILY_LIMIT,
      exhausted,
    });

    showToast("실행 완료: " + runCalls + "곳 조회 · 검증 " + checked + "곳 (통과 " + passed + ", 재보정 " + drifted + ")");
    await loadAllData();
  } catch (err) {
    showToast(err.message || "실행 중 오류");
  } finally {
    verifyBatchRunning = false;
  }
}

function renderLearningTab() {
  const now = Date.now();
  const records = collectLearnedRecords(now);
  const seoulRecs = records.filter(r => r.region === "seoul");
  const ulsanRecs = records.filter(r => r.region === "ulsan");
  const seoulFull = seoulRecs.filter(r => r.status === "full").length;
  const seoulPart = seoulRecs.filter(r => r.status === "partial").length;
  const ulsanFull = ulsanRecs.filter(r => r.status === "full").length;
  const ulsanPart = ulsanRecs.filter(r => r.status === "partial").length;
  const expiredRecs = records.filter(r => r.status === "expired");

  if (["verify", "verify_passed", "verify_drifted"].includes(activeFilter)) {
    const day = getKstDateStr(now);
    const curSlot = getTodSlot(now);
    const quotaRec = fbState.auto_learn_quota?.[day] || {};
    const dailyUsed = Number(quotaRec.used) || 0;
    const dailyLimit = Number(quotaRec.limit) || 450;
    const latestRun = fbState.verify_reports?.latest || null;
    const verifyItemsMap = fbState.verify_reports?.items || {};
    const verifyList = Object.values(verifyItemsMap).filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0));

    // Per-TOD slot coverage across Seoul
    const seoulTrees = [fbState.learned_cycles?.seoul || {}, fbState.state?.learned_cycles?.seoul || {}];
    const slotCounts = { morning: 0, day: 0, evening: 0, night: 0 };
    const uniqueLearnedSeoul = new Set();
    for (const tree of seoulTrees) {
      for (const [id, slotsObj] of Object.entries(tree)) {
        if (!slotsObj || typeof slotsObj !== "object") continue;
        uniqueLearnedSeoul.add(id);
      }
    }
    for (const id of uniqueLearnedSeoul) {
      const mergedSlots = { ...(seoulTrees[1][id] || {}), ...(seoulTrees[0][id] || {}) };
      for (const sk of ["morning", "day", "evening", "night"]) {
        if (mergedSlots[sk] && mergedSlots[sk].dirs && Object.keys(mergedSlots[sk].dirs).length) {
          slotCounts[sk]++;
        }
      }
    }

    const totalVerified = verifyList.length;
    const passedTotal = verifyList.filter(v => v.status === "passed").length;
    const driftedTotal = verifyList.filter(v => v.status === "drifted").length;
    const passRate = totalVerified ? ((passedTotal / totalVerified) * 100).toFixed(1) : "—";
    const avgErrs = verifyList.map(v => v.avgDiffSec).filter(x => typeof x === "number");
    const overallAvgDiff = avgErrs.length ? (avgErrs.reduce((a, b) => a + b, 0) / avgErrs.length).toFixed(1) : "—";
    const covPct = Math.min(100, (uniqueLearnedSeoul.size / seoulTotalCount) * 100).toFixed(1);

    admBulkActions.innerHTML =
      '<button type="button" class="adm-btn primary" id="btnRunVerifyNow"' + (verifyBatchRunning ? " disabled" : "") + '>' +
        (verifyBatchRunning ? "실행 중…" : "지금 이어서 학습·검증 (10곳)") +
      '</button>';
    document.getElementById("btnRunVerifyNow")?.addEventListener("click", () => runAdminSeoulVerifyBatch(10));

    const methodHtml =
      '<div class="learn-card" style="margin-bottom:12px;">' +
        '<div class="learn-card-head"><span>자동 학습 · 정확도 검증 방법</span><span class="adm-badge ok">2시간마다 자동 실행 (GitHub Actions)</span></div>' +
        '<div class="adm-meta-row" style="margin-top:8px;">' +
          '<span class="adm-meta-chip">1. 예측 vs 실제 서울 API(T-Data) 방향별 1:1 대조</span>' +
          '<span class="adm-meta-chip">2. 색상 일치 + 오차 ±2초 이내면 검증 통과</span>' +
          '<span class="adm-meta-chip">3. 오차 3초 이상 시 즉시 최신 주기로 재보정(EMA 0.6/0.4)</span>' +
          '<span class="adm-meta-chip">4. 일일 한도 1,000회 중 자동 러너 최대 450회 제한 (사용자 550회+ 보호)</span>' +
        '</div>' +
        (latestRun
          ? '<div class="adm-item-sub" style="margin-top:8px;">최근 실행 (' + (latestRun.source === "admin" ? "관리자 수동" : "자동 스케줄") + '): ' +
              fmtDate(latestRun.at, true) + ' · 조회 ' + (latestRun.runCalls || 0) + '곳 · 검증 ' + (latestRun.checked || 0) + '곳 (통과 ' + (latestRun.passed || 0) + ', 재보정 ' + (latestRun.drifted || 0) + ') · 학습 갱신 ' + (latestRun.learnedUpdated || 0) + '곳</div>'
          : '<div class="adm-item-sub" style="margin-top:8px;">아직 백그라운드 검증 실행 기록이 없습니다. 위 버튼을 누르면 지금 바로 10곳을 검증·학습할 수 있습니다.</div>') +
      '</div>';

    const progressHtml =
      '<div class="learn-summary">' +
        '<div class="learn-card">' +
          '<div class="learn-card-head"><span>서울 전체 누적 학습 커버리지</span><span>' + uniqueLearnedSeoul.size + ' / ' + seoulTotalCount + ' (' + covPct + '%)</span></div>' +
          '<div class="learn-bar"><div class="learn-bar-full" style="width:' + covPct + '%"></div></div>' +
          '<div class="learn-card-sub">현재 시간대(' + (TOD_LABELS[curSlot] || curSlot) + '): 완료 ' + seoulFull + ' · 진행 중 ' + seoulPart + ' · 만료 ' + seoulRecs.filter(r => r.status === "expired").length + '</div>' +
          '<div class="adm-meta-row" style="margin-top:6px;">' +
            '<span class="adm-meta-chip">출근(07-10): ' + slotCounts.morning + '곳</span>' +
            '<span class="adm-meta-chip">낮(10-17): ' + slotCounts.day + '곳</span>' +
            '<span class="adm-meta-chip">퇴근(17-21): ' + slotCounts.evening + '곳</span>' +
            '<span class="adm-meta-chip">심야(21-07): ' + slotCounts.night + '곳</span>' +
          '</div>' +
        '</div>' +
        '<div class="learn-card">' +
          '<div class="learn-card-head"><span>예측 정확도 검증 현황</span><span>누적 ' + totalVerified + '곳 검증됨</span></div>' +
          '<div class="adm-meta-row" style="margin-top:8px;">' +
            '<span class="adm-meta-chip" style="color:var(--green);">통과율: ' + passRate + '% (' + passedTotal + '/' + totalVerified + ')</span>' +
            '<span class="adm-meta-chip" style="color:var(--yellow);">오차 재보정: ' + driftedTotal + '곳</span>' +
            '<span class="adm-meta-chip">평균 오차: ±' + overallAvgDiff + '초</span>' +
            '<span class="adm-meta-chip">오늘 자동 API: ' + dailyUsed + ' / ' + dailyLimit + '회' + (quotaRec.exhausted ? ' (한도 도달)' : '') + '</span>' +
          '</div>' +
        '</div>' +
      '</div>';

    const filteredVerify = verifyList.filter(v => {
      if (activeFilter === "verify_passed" && v.status !== "passed") return false;
      if (activeFilter === "verify_drifted" && v.status !== "drifted") return false;
      const meta = resolveMeta(v.id);
      return matchesQuery(v.id, meta);
    });

    if (!filteredVerify.length) {
      tabContent.innerHTML = methodHtml + progressHtml + '<div class="adm-empty">아직 교차로별 검증 로그가 없습니다. 상단 <b>지금 이어서 학습·검증 (10곳)</b>을 눌러 바로 확인해 보세요.</div>';
      return;
    }

    tabContent.innerHTML = methodHtml + progressHtml + filteredVerify.slice(0, 120).map(v => {
      const meta = resolveMeta(v.id);
      const isOk = v.status === "passed";
      const samplesHtml = Array.isArray(v.samples) && v.samples.length
        ? '<div class="adm-meta-row">' + v.samples.map(s =>
            '<span class="adm-meta-chip" style="color:' + (s.passed ? "var(--green)" : "var(--yellow)") + ';">' +
              escapeHtml(s.label) + ': 예측 ' + escapeHtml(s.predPhase) + ' ' + s.predSec + '초 vs 실제 ' + escapeHtml(s.livePhase) + ' ' + s.liveSec + '초 (' + s.diffSec + '초차)' +
            '</span>'
          ).join("") + '</div>'
        : '';
      return (
        '<div class="adm-item ' + (isOk ? "is-online" : "is-urgent") + '">' +
          '<div class="adm-item-main">' +
            '<div class="adm-item-title">' +
              (isOk ? '<span class="adm-badge ok">검증 통과 (±2초)</span>' : '<span class="adm-badge warn">오차 감지 · 재보정됨</span>') +
              '<span>' + escapeHtml(v.name || meta.name) + '</span>' +
              '<span class="adm-badge sky">' + (TOD_LABELS[v.slot] || v.slot || "—") + '</span>' +
              '<span class="adm-badge">색 일치 ' + (v.colorMatches || 0) + '/' + (v.compared || 0) + '</span>' +
              (v.avgDiffSec != null ? '<span class="adm-badge">평균 오차 ±' + v.avgDiffSec + '초</span>' : '') +
              '<span class="adm-badge">' + (v.source === "admin" ? "관리자 실행" : "자동 스케줄") + '</span>' +
            '</div>' +
            samplesHtml +
            '<div class="adm-item-sub">ID ' + escapeHtml(v.id) + ' · 검증 시각: ' + fmtDate(v.at, true) + ' (' + fmtAgeSec(v.at, now) + ')</div>' +
          '</div>' +
          '<div class="adm-item-actions">' +
            mapLinkHtml(meta) +
            '<button type="button" class="adm-btn" data-act="test-seoul-api" data-id="' + escapeHtml(v.id) + '">API 재조회</button>' +
          '</div>' +
        '</div>'
      );
    }).join("");
    return;
  }

  if (expiredRecs.length) {
    const isArmed = armedActionKey === "bulk-clean-expired";
    admBulkActions.innerHTML =
      '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "danger") + '" id="btnCleanExpired">' +
        (isArmed ? "확인: 만료 " + expiredRecs.length + "건 삭제" : "만료된 캐시 " + expiredRecs.length + "건 정리") +
      '</button>';
    document.getElementById("btnCleanExpired")?.addEventListener("click", () => {
      armOrConfirm("bulk-clean-expired", async () => {
        try {
          await Promise.all(expiredRecs.slice(0, 60).map(r =>
            adminWrite("learned_cycles/" + encodeURIComponent(r.region) + "/" + encodeURIComponent(r.id) + "/" + encodeURIComponent(r.slot), "DELETE")
          ));
          showToast("만료된 학습 캐시를 정리했습니다");
          await loadAllData();
        } catch (err) {
          showToast(err.message || "정리 실패");
        }
      });
    });
  }

  const seoulFullPct = Math.min(100, (seoulFull / seoulTotalCount) * 100).toFixed(1);
  const seoulPartPct = Math.min(100 - Number(seoulFullPct), (seoulPart / seoulTotalCount) * 100).toFixed(1);
  const ulsanFullPct = Math.min(100, (ulsanFull / ulsanTotalCount) * 100).toFixed(1);
  const ulsanPartPct = Math.min(100 - Number(ulsanFullPct), (ulsanPart / ulsanTotalCount) * 100).toFixed(1);

  const summaryHtml =
    '<div class="learn-summary">' +
      '<div class="learn-card">' +
        '<div class="learn-card-head"><span>서울 학습 현황</span><span>' + (seoulFull + seoulPart) + ' / ' + seoulTotalCount + '</span></div>' +
        '<div class="learn-bar"><div class="learn-bar-full" style="width:' + seoulFullPct + '%"></div><div class="learn-bar-part" style="width:' + seoulPartPct + '%"></div></div>' +
        '<div class="learn-card-sub">완전 학습 ' + seoulFull + '곳 · 학습 중 ' + seoulPart + '곳 (초록=완료, 노랑=전환 대기)</div>' +
      '</div>' +
      '<div class="learn-card">' +
        '<div class="learn-card-head"><span>울산 학습 현황</span><span>' + (ulsanFull + ulsanPart) + ' / ' + ulsanTotalCount + '</span></div>' +
        '<div class="learn-bar"><div class="learn-bar-full" style="width:' + ulsanFullPct + '%"></div><div class="learn-bar-part" style="width:' + ulsanPartPct + '%"></div></div>' +
        '<div class="learn-card-sub">완전 학습 ' + ulsanFull + '곳 · 학습 중 ' + ulsanPart + '곳</div>' +
      '</div>' +
    '</div>';

  const filtered = records
    .filter(r => (activeFilter === "all" ? true : r.status === activeFilter))
    .filter(r => matchesQuery(r.id, r.meta))
    .sort((a, b) => b.at - a.at);

  if (!filtered.length) {
    tabContent.innerHTML = summaryHtml + '<div class="adm-empty">해당 조건의 학습 기록이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = summaryHtml + filtered.slice(0, 120).map(r => {
    const statusBadge = r.status === "full"
      ? '<span class="adm-badge ok">완전 학습 (' + r.fullCount + '방향)</span>'
      : r.status === "partial"
        ? '<span class="adm-badge warn">학습 중 (전환 대기)</span>'
        : '<span class="adm-badge">만료됨</span>';
    return (
      '<div class="adm-item">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge sky">' + (r.region === "seoul" ? "서울" : "울산") + '</span>' +
            '<span>' + escapeHtml(r.meta.name) + '</span>' +
            statusBadge +
          '</div>' +
          '<div class="adm-item-sub">' +
            (TOD_LABELS[r.slot] || r.slot) + ' · ' + escapeHtml(r.sampleCycle) + ' · ' + fmtAgeSec(r.at, now) +
          '</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          mapLinkHtml(r.meta) +
          (r.region === "seoul"
            ? '<button type="button" class="adm-btn" data-act="test-seoul-api" data-id="' + escapeHtml(r.id) + '">API 테스트</button>'
            : '') +
          '<button type="button" class="adm-btn danger" data-act="del-learned" data-id="' + escapeHtml(r.region + "|" + r.id + "|" + r.slot) + '">캐시 삭제</button>' +
        '</div>' +
      '</div>'
    );
  }).join("");
}

function renderCustomTab() {
  const custom = fbState.custom || {};
  const rows = Object.entries(custom)
    .map(([id, cw]) => ({ id, cw, meta: resolveMeta(id) }))
    .filter(r => {
      if (!r.cw) return false;
      if (activeFilter === "ped" && r.cw.signalType === "car") return false;
      if (activeFilter === "car" && r.cw.signalType !== "car") return false;
      return matchesQuery(r.id, r.meta);
    });

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">조건에 맞는 직접 등록 신호등이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => {
    const delKey = "del:" + r.id;
    const isArmed = armedActionKey === delKey;
    return (
      '<div class="adm-item">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge ok">' + (r.cw.signalType === "car" ? "차량" : "보행") + '</span>' +
            '<span>' + escapeHtml(r.cw.name) + '</span>' +
            (r.cw.by?.deviceLabel ? '<span class="adm-badge">' + escapeHtml(r.cw.by.deviceLabel) + '</span>' : '') +
            (r.cw.by?.ip ? '<span class="adm-badge">IP ' + escapeHtml(r.cw.by.ip) + '</span>' : '') +
          '</div>' +
          '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + (r.cw.by?.deviceId ? ' · 생성자 ' + escapeHtml(r.cw.by.deviceId) : '') + ' · ' + escapeHtml(r.cw.dong || "") + '</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          mapLinkHtml(r.meta) +
          '<button type="button" class="adm-btn" data-act="edit-custom" data-id="' + escapeHtml(r.id) + '">수정</button>' +
          '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "danger") + '" data-act="del-custom" data-id="' + escapeHtml(r.id) + '">' +
            (isArmed ? "확인: 영구 삭제" : "영구 삭제") +
          '</button>' +
        '</div>' +
      '</div>'
    );
  }).join("");
}

function renderHiddenTab() {
  const adminHidden = fbState.admin_hidden || {};
  const rows = Object.entries(adminHidden)
    .filter(([, v]) => !!v)
    .map(([id]) => ({ id, meta: resolveMeta(id) }))
    .filter(r => matchesQuery(r.id, r.meta));

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">전역 숨김 처리된 신호등이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => (
    '<div class="adm-item">' +
      '<div class="adm-item-main">' +
        '<div class="adm-item-title">' +
          '<span class="adm-badge danger">전역 숨김</span>' +
          '<span>' + escapeHtml(r.meta.name) + '</span>' +
        '</div>' +
        '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + ' · ' + escapeHtml(r.meta.region) + '</div>' +
      '</div>' +
      '<div class="adm-item-actions">' +
        mapLinkHtml(r.meta) +
        '<button type="button" class="adm-btn primary" data-act="unhide" data-id="' + escapeHtml(r.id) + '">숨김 해제(복원)</button>' +
      '</div>' +
    '</div>'
  )).join("");
}

function renderManualTab() {
  const anchors = fbState.anchors || {};
  const cfgs = fbState.cfgs || {};
  const ids = new Set([...Object.keys(anchors), ...Object.keys(cfgs)]);
  const rows = [];
  for (const id of ids) {
    const meta = resolveMeta(id);
    if (!matchesQuery(id, meta)) continue;
    const a = anchors[id] || null;
    const c = cfgs[id] || null;
    rows.push({ id, meta, a, c, at: a?.ts || 0 });
  }
  rows.sort((a, b) => b.at - a.at);

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">저장된 수동 시간 데이터가 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.slice(0, 100).map(r => {
    const resetKey = "reset:" + r.id;
    const isArmed = armedActionKey === resetKey;
    return (
      '<div class="adm-item">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge sky">' + escapeHtml(r.meta.region) + '</span>' +
            '<span>' + escapeHtml(r.meta.name) + '</span>' +
            (r.c ? '<span class="adm-badge ok">빨강 ' + r.c.red + '초 / 초록 ' + r.c.green + '초</span>' : '') +
          '</div>' +
          '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + ' · 최근 동기화 ' + fmtDate(r.at) + '</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          mapLinkHtml(r.meta) +
          '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "danger") + '" data-act="reset-manual" data-id="' + escapeHtml(r.id) + '">' +
            (isArmed ? "확인: 초기화" : "수동 시간 초기화") +
          '</button>' +
        '</div>' +
      '</div>'
    );
  }).join("");
}

function getUserAlias(devId) {
  return fbState.user_aliases?.[devId]?.alias || "";
}

function ipToKey(ip) {
  return String(ip || "").replace(/[.#$\[\]]/g, "_");
}

function actionLabel(a) {
  if (a === "cfg") return "주기 측정";
  if (a === "anchor") return "현재시간·색 기록";
  if (a === "position") return "위치 이동";
  if (a === "custom") return "신규 등록";
  if (a === "delete_custom") return "직접 삭제";
  if (a === "group") return "신호 묶기";
  if (a === "feedback") return "정확도 투표";
  if (a === "missing_report") return "없음 제보";
  if (a === "reset") return "초기화";
  return a || "수정";
}

function actionDetail(r) {
  const n = r.next;
  const p = r.prev;
  if (!n) return "";
  if (r.action === "anchor") {
    const cur = n.phase === "green" ? "초록불" : (n.phase === "red" ? "빨강불" : "");
    const prevStr = p && p.phase ? ((p.phase === "green" ? "초록" : "빨강") + " → ") : "";
    return prevStr + "지금 " + cur + " 기록";
  }
  if (r.action === "cfg" && n.red && n.green) {
    const prevStr = p && p.red && p.green ? (p.red + "/" + p.green + "초 → ") : "";
    return prevStr + "빨강 " + n.red + "초 / 초록 " + n.green + "초";
  }
  if (r.action === "feedback") return n.vote === "ok" ? "맞아요" : "틀려요";
  if (r.action === "missing_report") return "누적 " + (n.count || 1) + "건";
  if (r.action === "custom") return n.name || "";
  if (r.action === "position") return "길이 " + (n.lengthNum || "") + "m";
  return "";
}

async function revertAuditEntry(logId, log) {
  if (!log || !log.id) return;
  const tid = encodeURIComponent(log.id);
  const path = log.action === "cfg" ? "cfgs/" + tid
    : log.action === "anchor" || log.action === "reset" ? "anchors/" + tid
    : log.action === "position" ? "positions/" + tid
    : log.action === "custom" ? "custom/" + tid
    : log.action === "group" ? "groups"
    : null;
  if (path) {
    if (log.prev === null || log.prev === undefined) {
      await adminWrite(path, "DELETE");
    } else {
      await adminWrite(path, "PUT", log.prev);
    }
  }
  await adminWrite("audit_logs/" + encodeURIComponent(logId), "DELETE");
  if (fbState.audit_logs) delete fbState.audit_logs[logId];
}

function renderUsersTab() {
  const logs = fbState.audit_logs || {};
  const blockedDevs = fbState.blocked_devices || {};
  const blockedIps = fbState.blocked_ips || {};
  const sub = activeFilter || "logs";

  if (selectedUserFilter) {
    const labelText = selectedUserFilter.startsWith("ip:")
      ? ("IP " + selectedUserFilter.slice(3))
      : (getUserAlias(selectedUserFilter) || selectedUserFilter);
    admBulkActions.innerHTML =
      '<span class="adm-badge ok">필터: ' + escapeHtml(labelText) + '</span>' +
      '<button type="button" class="adm-btn" id="btnMapSelectedUser">지도에서 보기</button>' +
      '<button type="button" class="adm-btn ghost" id="btnClearUserFilter">전체 사용자 보기</button>';
    document.getElementById("btnMapSelectedUser")?.addEventListener("click", () => {
      activeSection = "map";
      activeTab = "map";
      activeFilter = "user_activity";
      renderSectionChrome();
      renderFilterChips();
      renderTab();
    });
    document.getElementById("btnClearUserFilter")?.addEventListener("click", () => {
      selectedUserFilter = "";
      renderTab();
    });
  }

  if (sub === "visitors" || sub.startsWith("v_")) {
    const now = Date.now();
    const ONLINE_MS = 2 * 60 * 1000;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const todayStart = startOfDay.getTime();

    const actCounts = new Map();
    const createdCounts = new Map();
    for (const log of Object.values(logs)) {
      if (!log?.deviceId) continue;
      actCounts.set(log.deviceId, (actCounts.get(log.deviceId) || 0) + 1);
    }
    for (const cw of Object.values(fbState.custom || {})) {
      if (!cw?.by?.deviceId) continue;
      createdCounts.set(cw.by.deviceId, (createdCounts.get(cw.by.deviceId) || 0) + 1);
    }

    const perDevice = new Map();
    for (const [devId, v] of Object.entries(fbState.visitors || {})) {
      if (!v) continue;
      perDevice.set(devId, {
        deviceId: devId,
        deviceLabel: v.deviceLabel || "알 수 없는 기기",
        ip: v.ip || null,
        screen: v.screen || null,
        lang: v.lang || null,
        ua: v.ua || null,
        mode: v.mode || null,
        lastTarget: v.lastTarget || null,
        lastTargetId: v.lastTargetId || null,
        firstSeen: v.firstSeen || v.lastSeen || 0,
        lastSeen: v.lastSeen || 0,
        visits: v.visits || 1,
        actions: actCounts.get(devId) || 0,
        created: createdCounts.get(devId) || 0,
      });
    }
    for (const log of Object.values(logs)) {
      const devId = log?.deviceId;
      if (!devId) continue;
      if (!perDevice.has(devId)) {
        perDevice.set(devId, {
          deviceId: devId,
          deviceLabel: log.deviceLabel || "알 수 없는 기기",
          ip: log.ip || null,
          screen: log.screen || null,
          lang: null,
          ua: log.ua || null,
          mode: log.mode || null,
          lastTarget: null,
          lastTargetId: null,
          firstSeen: log.at || 0,
          lastSeen: log.at || 0,
          visits: 1,
          actions: actCounts.get(devId) || 0,
          created: createdCounts.get(devId) || 0,
        });
      } else {
        const cur = perDevice.get(devId);
        if (log.ip && !cur.ip) cur.ip = log.ip;
        if ((log.at || 0) > cur.lastSeen) cur.lastSeen = log.at;
      }
    }

    // Group devices by IP (same IP => same user)
    const grouped = new Map();
    for (const d of perDevice.values()) {
      const gk = userGroupKey(d.deviceId, d.ip);
      if (!grouped.has(gk)) {
        grouped.set(gk, {
          groupKey: gk,
          deviceId: d.deviceId,
          deviceIds: [d.deviceId],
          deviceLabels: [d.deviceLabel],
          devices: [d],
          ip: d.ip,
          screen: d.screen,
          mode: d.mode,
          lastTarget: d.lastTarget,
          firstSeen: d.firstSeen || d.lastSeen || 0,
          lastSeen: d.lastSeen || 0,
          visits: d.visits || 1,
          actions: d.actions || 0,
          created: d.created || 0,
        });
      } else {
        const g = grouped.get(gk);
        g.deviceIds.push(d.deviceId);
        if (d.deviceLabel && !g.deviceLabels.includes(d.deviceLabel)) g.deviceLabels.push(d.deviceLabel);
        g.devices.push(d);
        g.visits += (d.visits || 1);
        g.actions += (d.actions || 0);
        g.created += (d.created || 0);
        if (d.firstSeen && (!g.firstSeen || d.firstSeen < g.firstSeen)) g.firstSeen = d.firstSeen;
        if ((d.lastSeen || 0) >= (g.lastSeen || 0)) {
          g.lastSeen = d.lastSeen || 0;
          g.deviceId = d.deviceId;
          if (d.screen) g.screen = d.screen;
          if (d.mode) g.mode = d.mode;
          if (d.lastTarget) g.lastTarget = d.lastTarget;
        }
      }
    }

    const q = searchQuery.toLowerCase();
    const rows = Array.from(grouped.values())
      .map(v => {
        const online = !!(v.lastSeen && (now - v.lastSeen) <= ONLINE_MS);
        const today = !!(v.lastSeen && v.lastSeen >= todayStart);
        const devBlocked = v.deviceIds.some(did => !!blockedDevs[did]);
        const ipKey = v.ip ? ipToKey(v.ip) : "";
        const ipBlocked = !!(ipKey && blockedIps[ipKey]);
        const alias = v.deviceIds.map(did => getUserAlias(did)).find(Boolean) || "";
        return { ...v, alias, online, today, devBlocked, ipKey, ipBlocked, blocked: devBlocked || ipBlocked };
      })
      .filter(v => {
        if (selectedUserFilter && !v.deviceIds.some(did => matchesSelectedUser(did, v.ip))) return false;
        if (sub === "v_online" && !v.online) return false;
        if (sub === "v_today" && !v.today) return false;
        if (sub === "v_active" && v.actions === 0 && v.created === 0) return false;
        if (sub === "v_browse" && (v.actions > 0 || v.created > 0)) return false;
        if (sub === "v_blocked" && !v.blocked) return false;
        if (!q) return true;
        return v.alias.toLowerCase().includes(q) ||
          v.deviceIds.some(did => did.toLowerCase().includes(q)) ||
          v.deviceLabels.some(lbl => lbl.toLowerCase().includes(q)) ||
          (v.ip || "").toLowerCase().includes(q) ||
          (v.lastTarget || "").toLowerCase().includes(q);
      })
      .sort((a, b) => (b.online - a.online) || ((b.lastSeen || 0) - (a.lastSeen || 0)));

    if (!rows.length) {
      tabContent.innerHTML =
        '<div class="adm-empty">' +
          '표시할 접속자가 아직 없습니다.<br>' +
          '<span style="font-size:11.5px;color:var(--text-dim);">1) 상단 <b>규칙/UID</b>에서 최신 규칙(<code>visitors</code> 포함)을 복사해 Firebase Console에 게시했는지 확인해 주세요.<br>2) 그다음 메인 지도(<code>/signal/</code>)를 한 번 새로고침하면 내 기기부터 바로 표시됩니다.</span>' +
        '</div>';
      return;
    }

    tabContent.innerHTML = rows.slice(0, 200).map(v => {
      const toneCls = v.blocked ? "is-blocked" : v.online ? "is-online" : "";
      const primaryLabel = v.deviceLabels[0] || "알 수 없는 기기";
      return (
        '<div class="adm-item ' + toneCls + '">' +
          '<div class="adm-item-main">' +
            '<div class="adm-item-title">' +
              (v.online ? '<span class="adm-badge ok">접속 중</span>' : v.today ? '<span class="adm-badge sky">오늘</span>' : '<span class="adm-badge">이전 방문</span>') +
              (v.alias ? '<span class="adm-badge ok">별명: ' + escapeHtml(v.alias) + '</span>' : '') +
              (v.ip ? '<span class="adm-badge sky">IP ' + escapeHtml(v.ip) + '</span>' : '') +
              v.deviceLabels.map(lbl => '<span class="adm-badge">' + escapeHtml(lbl) + '</span>').join("") +
              (v.deviceIds.length > 1 ? '<span class="adm-badge warn">기기 ' + v.deviceIds.length + '대 통합</span>' : '<span>' + escapeHtml(v.deviceId) + '</span>') +
              (v.devBlocked ? '<span class="adm-badge danger">기기 차단됨</span>' : '') +
              (v.ipBlocked ? '<span class="adm-badge danger">IP 차단됨</span>' : '') +
            '</div>' +
            '<div class="adm-meta-row">' +
              '<span class="adm-meta-chip">방문 ' + v.visits + '회</span>' +
              (v.screen ? '<span class="adm-meta-chip">화면 ' + escapeHtml(v.screen) + '</span>' : '') +
              (v.mode ? '<span class="adm-meta-chip">' + (v.mode === "car" ? "차량 모드" : "보행 모드") + '</span>' : '') +
              (v.lastTarget ? '<span class="adm-meta-chip">본 신호: ' + escapeHtml(v.lastTarget) + '</span>' : '') +
              (v.actions > 0 ? '<span class="adm-meta-chip" style="color:var(--yellow);">수정·제보 ' + v.actions + '건</span>' : '<span class="adm-meta-chip">단순 조회</span>') +
              (v.created > 0 ? '<span class="adm-meta-chip" style="color:var(--green);">등록 ' + v.created + '곳</span>' : '') +
            '</div>' +
            '<div class="adm-item-sub">마지막 접속: ' + fmtDate(v.lastSeen, true) + ' (' + fmtAgeSec(v.lastSeen) + ') · 최초 접속: ' + fmtDate(v.firstSeen, true) + '</div>' +
          '</div>' +
          '<div class="adm-item-actions">' +
            '<button type="button" class="adm-btn ghost" data-act="toggle-visitor-detail" data-id="' + escapeHtml(v.groupKey) + '">상세 정보</button>' +
            (v.actions > 0
              ? '<button type="button" class="adm-btn" data-act="filter-user" data-id="' + escapeHtml(v.groupKey) + '">활동 이력</button>'
              : '') +
            '<button type="button" class="adm-btn" data-act="set-alias" data-id="' + escapeHtml(v.deviceId + "|" + primaryLabel + "|" + (v.ip || "")) + '">별명 설정</button>' +
            (!v.devBlocked
              ? '<button type="button" class="adm-btn danger" data-act="block-dev" data-id="' + escapeHtml(v.deviceId + "|" + primaryLabel + "|" + (v.ip || "")) + '">기기 차단</button>'
              : '<button type="button" class="adm-btn" data-act="unblock-dev" data-id="' + escapeHtml(v.deviceId) + '">기기 차단 해제</button>') +
            (v.ip
              ? (!v.ipBlocked
                  ? '<button type="button" class="adm-btn danger" data-act="block-ip" data-id="' + escapeHtml(v.ip) + '">IP 차단</button>'
                  : '<button type="button" class="adm-btn" data-act="unblock-ip" data-id="' + escapeHtml(v.ipKey) + '">IP 차단 해제</button>')
              : '') +
          '</div>' +
          '<div class="adm-detail-box" data-detail-for="vis:' + escapeHtml(v.groupKey) + '" hidden>' +
            v.devices.map(d =>
              '<div class="adm-detail-grid" style="border-bottom:1px solid var(--border);padding-bottom:6px;">' +
                '<div class="adm-detail-kv"><b>기기 ID (' + escapeHtml(d.deviceLabel) + ')</b>' + escapeHtml(d.deviceId) + '</div>' +
                '<div class="adm-detail-kv"><b>화면 / 언어 / 방문</b>' + escapeHtml((d.screen || "—") + " / " + (d.lang || "—") + " / " + d.visits + "회") + '</div>' +
                '<div class="adm-detail-kv"><b>마지막 본 신호</b>' + escapeHtml((d.lastTarget || "—") + (d.lastTargetId ? " (" + d.lastTargetId + ")" : "")) + '</div>' +
                '<div class="adm-detail-kv"><b>접속 시각</b>' + escapeHtml(fmtDate(d.lastSeen, true)) + '</div>' +
              '</div>' +
              (d.ua ? '<div class="adm-detail-kv"><b>User-Agent</b>' + escapeHtml(d.ua) + '</div>' : '')
            ).join("") +
          '</div>' +
        '</div>'
      );
    }).join("");
    return;
  }

  if (sub === "blocked") {
    const devRows = Object.entries(blockedDevs).filter(([, v]) => !!v);
    const ipRows = Object.entries(blockedIps).filter(([, v]) => !!v);
    if (!devRows.length && !ipRows.length) {
      tabContent.innerHTML = '<div class="adm-empty">차단된 기기나 IP가 없습니다.</div>';
      return;
    }
    tabContent.innerHTML =
      devRows.map(([devId, info]) => {
        const alias = getUserAlias(devId);
        return (
          '<div class="adm-item">' +
            '<div class="adm-item-main">' +
              '<div class="adm-item-title"><span class="adm-badge danger">차단된 기기</span>' + (alias ? '<span class="adm-badge ok">' + escapeHtml(alias) + '</span>' : '') + '<span>' + escapeHtml(devId) + '</span></div>' +
              '<div class="adm-item-sub">' + escapeHtml(info?.label || "") + (info?.ip ? " · IP " + escapeHtml(info.ip) : "") + ' · ' + fmtDate(info?.at) + '</div>' +
            '</div>' +
            '<div class="adm-item-actions"><button type="button" class="adm-btn primary" data-act="unblock-dev" data-id="' + escapeHtml(devId) + '">차단 해제</button></div>' +
          '</div>'
        );
      }).join("") +
      ipRows.map(([ipKey, info]) => (
        '<div class="adm-item">' +
          '<div class="adm-item-main">' +
            '<div class="adm-item-title"><span class="adm-badge danger">차단된 IP</span><span>' + escapeHtml(info?.ip || ipKey) + '</span></div>' +
            '<div class="adm-item-sub">' + fmtDate(info?.at) + '</div>' +
          '</div>' +
          '<div class="adm-item-actions"><button type="button" class="adm-btn primary" data-act="unblock-ip" data-id="' + escapeHtml(ipKey) + '">차단 해제</button></div>' +
        '</div>'
      )).join("");
    return;
  }

  const entries = Object.entries(logs)
    .map(([logId, log]) => ({ logId, ...log, meta: resolveMeta(log.id) }))
    .filter(r => {
      if (!matchesSelectedUser(r.deviceId, r.ip)) return false;
      if (!searchQuery) return true;
      const q = searchQuery.toLowerCase();
      const alias = getUserAlias(r.deviceId).toLowerCase();
      return matchesQuery(r.id, r.meta) ||
        alias.includes(q) ||
        (r.deviceId || "").toLowerCase().includes(q) ||
        (r.deviceLabel || "").toLowerCase().includes(q) ||
        (r.ip || "").toLowerCase().includes(q) ||
        actionLabel(r.action).toLowerCase().includes(q);
    })
    .sort((a, b) => (b.at || 0) - (a.at || 0));

  if (sub === "by_user") {
    const groups = new Map();
    const ensureGroup = (devId, label, ip, at) => {
      const k = userGroupKey(devId, ip);
      if (!groups.has(k)) {
        groups.set(k, {
          groupKey: k,
          deviceId: devId,
          deviceIds: devId ? [devId] : [],
          deviceLabel: label || "알 수 없는 기기",
          deviceLabels: label ? [label] : [],
          ip: ip || null,
          count: 0,
          lastAt: at || 0,
          items: [],
          created: [],
        });
      }
      const g = groups.get(k);
      if (devId && !g.deviceIds.includes(devId)) g.deviceIds.push(devId);
      if (label && !g.deviceLabels.includes(label)) g.deviceLabels.push(label);
      return g;
    };

    for (const r of entries) {
      const g = ensureGroup(r.deviceId || "unknown", r.deviceLabel, r.ip, r.at);
      g.count++;
      if (r.ip && !g.ip) g.ip = r.ip;
      if ((r.at || 0) > g.lastAt) {
        g.lastAt = r.at;
        if (r.deviceId) g.deviceId = r.deviceId;
      }
      g.items.push(r);
    }

    for (const [cid, cw] of Object.entries(fbState.custom || {})) {
      if (!cw || !cw.by?.deviceId) continue;
      if (!matchesSelectedUser(cw.by.deviceId, cw.by.ip)) continue;
      const g = ensureGroup(cw.by.deviceId, cw.by.deviceLabel, cw.by.ip, 0);
      if (cw.by.ip && !g.ip) g.ip = cw.by.ip;
      g.created.push({ id: cid, cw });
    }

    const userRows = Array.from(groups.values());
    if (!userRows.length) {
      tabContent.innerHTML = '<div class="adm-empty">기록된 사용자가 없습니다.</div>';
      return;
    }

    tabContent.innerHTML = userRows.map(g => {
      const alias = g.deviceIds.map(did => getUserAlias(did)).find(Boolean) || "";
      const devBlocked = g.deviceIds.some(did => !!blockedDevs[did]);
      const ipKey = g.ip ? ipToKey(g.ip) : "";
      const ipBlocked = !!(ipKey && blockedIps[ipKey]);
      const revKey = "revuser:" + g.groupKey;
      const isArmed = armedActionKey === revKey;
      const createdHtml = g.created.length
        ? '<div class="adm-item-sub" style="margin-top:6px;color:var(--sky);">만든 신호등 (' + g.created.length + '곳): ' +
            g.created.map(x =>
              '<a href="./?lat=' + encodeURIComponent(x.cw.lat) + '&lng=' + encodeURIComponent(x.cw.lon) + '&lv=3" target="_blank" rel="noopener" style="color:var(--green);text-decoration:underline;margin-right:6px;">' +
                escapeHtml(x.cw.name) +
              '</a>'
            ).join("") +
          '</div>'
        : '';
      return (
        '<div class="adm-item">' +
          '<div class="adm-item-main">' +
            '<div class="adm-item-title">' +
              (alias ? '<span class="adm-badge ok">별명: ' + escapeHtml(alias) + '</span>' : '') +
              (g.ip ? '<span class="adm-badge sky">IP ' + escapeHtml(g.ip) + '</span>' : '') +
              g.deviceLabels.map(lbl => '<span class="adm-badge">' + escapeHtml(lbl) + '</span>').join("") +
              (g.deviceIds.length > 1 ? '<span class="adm-badge warn">기기 ' + g.deviceIds.length + '대 통합</span>' : '<span>' + escapeHtml(g.deviceId) + '</span>') +
              '<span class="adm-badge warn">활동 ' + g.count + '건</span>' +
              (g.created.length ? '<span class="adm-badge ok">생성 ' + g.created.length + '곳</span>' : '') +
              (devBlocked ? '<span class="adm-badge danger">기기 차단됨</span>' : '') +
              (ipBlocked ? '<span class="adm-badge danger">IP 차단됨</span>' : '') +
            '</div>' +
            '<div class="adm-item-sub">최근 활동: ' + fmtDate(g.lastAt, true) + ' · 대상: ' + g.items.slice(0, 3).map(x => escapeHtml(x.meta.name)).join(", ") + '</div>' +
            createdHtml +
          '</div>' +
          '<div class="adm-item-actions">' +
            '<button type="button" class="adm-btn" data-act="map-user" data-id="' + escapeHtml(g.groupKey) + '">지도에서 보기</button>' +
            '<button type="button" class="adm-btn" data-act="filter-user" data-id="' + escapeHtml(g.groupKey) + '">이 사용자 기록만</button>' +
            '<button type="button" class="adm-btn" data-act="set-alias" data-id="' + escapeHtml(g.deviceId + "|" + (g.deviceLabel || "") + "|" + (g.ip || "")) + '">별명 설정</button>' +
            '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "warn") + '" data-act="revert-user" data-id="' + escapeHtml(g.groupKey) + '">' +
              (isArmed ? "확인: " + g.count + "건 전부 되돌리기" : "수정 전부 되돌리기") +
            '</button>' +
            (!devBlocked
              ? '<button type="button" class="adm-btn danger" data-act="block-dev" data-id="' + escapeHtml(g.deviceId + "|" + (g.deviceLabel || "") + "|" + (g.ip || "")) + '">기기 차단</button>'
              : '<button type="button" class="adm-btn" data-act="unblock-dev" data-id="' + escapeHtml(g.deviceId) + '">기기 차단 해제</button>') +
            (g.ip
              ? (!ipBlocked
                  ? '<button type="button" class="adm-btn danger" data-act="block-ip" data-id="' + escapeHtml(g.ip) + '">IP 차단</button>'
                  : '<button type="button" class="adm-btn" data-act="unblock-ip" data-id="' + escapeHtml(ipKey) + '">IP 차단 해제</button>')
              : '') +
          '</div>' +
        '</div>'
      );
    }).join("");
    return;
  }

  if (!entries.length) {
    tabContent.innerHTML = '<div class="adm-empty">조건에 맞는 사용자 변경 이력이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = entries.slice(0, 120).map(r => {
    const alias = getUserAlias(r.deviceId);
    const devBlocked = !!blockedDevs[r.deviceId];
    const detail = actionDetail(r);
    const prevJson = r.prev != null ? JSON.stringify(r.prev, null, 2) : "없음";
    const nextJson = r.next != null ? JSON.stringify(r.next, null, 2) : "없음";
    return (
      '<div class="adm-item">' +
        '<div class="adm-item-main">' +
          '<div class="adm-item-title">' +
            '<span class="adm-badge sky">' + escapeHtml(actionLabel(r.action)) + '</span>' +
            '<span>' + escapeHtml(r.meta.name) + '</span>' +
            (detail ? '<span class="adm-badge ok">' + escapeHtml(detail) + '</span>' : '') +
            (alias ? '<span class="adm-badge warn">' + escapeHtml(alias) + '</span>' : '') +
            '<span class="adm-badge">' + escapeHtml(r.deviceLabel || "기기") + '</span>' +
            (r.ip ? '<span class="adm-badge">IP ' + escapeHtml(r.ip) + '</span>' : '') +
            (r.screen ? '<span class="adm-badge">' + escapeHtml(r.screen) + '</span>' : '') +
            (r.mode ? '<span class="adm-badge">' + (r.mode === "car" ? "차량" : "보행") + '</span>' : '') +
            (devBlocked ? '<span class="adm-badge danger">차단됨</span>' : '') +
          '</div>' +
          '<div class="adm-item-sub">기기ID: ' + escapeHtml(r.deviceId || "—") + ' · 대상ID: ' + escapeHtml(r.id || "—") + ' · ' + fmtDate(r.at, true) + ' (' + fmtAgeSec(r.at) + ')</div>' +
        '</div>' +
        '<div class="adm-item-actions">' +
          mapLinkHtml(r.meta) +
          '<button type="button" class="adm-btn ghost" data-act="toggle-log-detail" data-id="' + escapeHtml(r.logId) + '">상세 로그</button>' +
          (r.deviceId && !selectedUserFilter
            ? '<button type="button" class="adm-btn" data-act="filter-user" data-id="' + escapeHtml(r.deviceId) + '">이 사용자만</button>'
            : '') +
          (r.deviceId
            ? '<button type="button" class="adm-btn" data-act="set-alias" data-id="' + escapeHtml(r.deviceId + "|" + (r.deviceLabel || "") + "|" + (r.ip || "")) + '">별명</button>'
            : '') +
          '<button type="button" class="adm-btn warn" data-act="revert-log" data-id="' + escapeHtml(r.logId) + '">되돌리기</button>' +
          (!devBlocked && r.deviceId
            ? '<button type="button" class="adm-btn danger" data-act="block-dev" data-id="' + escapeHtml(r.deviceId + "|" + (r.deviceLabel || "") + "|" + (r.ip || "")) + '">기기 차단</button>'
            : '') +
        '</div>' +
        '<div class="adm-detail-box" data-detail-for="log:' + escapeHtml(r.logId) + '" hidden>' +
          '<div class="adm-detail-grid">' +
            '<div class="adm-detail-kv"><b>로그 ID</b>' + escapeHtml(r.logId) + '</div>' +
            '<div class="adm-detail-kv"><b>정확한 시각</b>' + escapeHtml(new Date(r.at || 0).toLocaleString("ko-KR")) + '</div>' +
            '<div class="adm-detail-kv"><b>기기 / IP</b>' + escapeHtml((r.deviceLabel || "—") + " / " + (r.ip || "미확인")) + '</div>' +
            '<div class="adm-detail-kv"><b>화면 / 모드</b>' + escapeHtml((r.screen || "—") + " / " + (r.mode || "—")) + '</div>' +
          '</div>' +
          (r.ua ? '<div class="adm-detail-kv"><b>User-Agent</b>' + escapeHtml(r.ua) + '</div>' : '') +
          '<div class="adm-detail-grid">' +
            '<div><b style="font-size:10.5px;color:var(--text-dim);">변경 전 (prev)</b><pre class="adm-detail-pre">' + escapeHtml(prevJson) + '</pre></div>' +
            '<div><b style="font-size:10.5px;color:var(--text-dim);">변경 후 (next)</b><pre class="adm-detail-pre">' + escapeHtml(nextJson) + '</pre></div>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }).join("");
}

function openEditModal(id) {
  const cur = fbState.custom?.[id];
  if (!cur) return;
  editId.value = id;
  editName.value = cur.name || "";
  editDong.value = cur.dong || "";
  editType.value = cur.signalType === "car" ? "car" : "ped";
  editLat.value = cur.lat ?? "";
  editLon.value = cur.lon ?? "";
  editModal.hidden = false;
  editName.focus();
}

editForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = editId.value;
  const cur = fbState.custom?.[id];
  if (!cur) return;
  const name = editName.value.trim();
  const lat = Number(editLat.value);
  const lon = Number(editLon.value);
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    showToast("이름과 좌표를 올바르게 입력해 주세요");
    return;
  }
  const updated = {
    ...cur,
    name,
    dong: editDong.value.trim(),
    signalType: editType.value === "car" ? "car" : "ped",
    lat,
    lon,
  };
  try {
    await adminWrite("custom/" + encodeURIComponent(id), "PUT", updated);
    fbState.custom[id] = updated;
    editModal.hidden = true;
    showToast("신호등 정보를 저장했습니다");
    renderDashboard();
  } catch (err) {
    showToast(err.message || "저장 실패");
  }
});

document.getElementById("editCloseBtn")?.addEventListener("click", () => { editModal.hidden = true; });
document.getElementById("editCancelBtn")?.addEventListener("click", () => { editModal.hidden = true; });

function openRulesModal() {
  const uid = session?.uid || "REPLACE_WITH_YOUR_ADMIN_UID";
  rulesUidText.textContent = uid;
  fetch("firebase.rules.json")
    .then(r => (r.ok ? r.text() : ""))
    .then(txt => {
      rulesPreview.value = txt.replace(/REPLACE_WITH_YOUR_ADMIN_UID/g, uid);
      rulesModal.hidden = false;
    })
    .catch(() => {
      rulesPreview.value = '{\n  "rules": {\n    "state": {\n      "admin_hidden": {\n        ".write": "auth != null && auth.uid === \'' + uid + '\'"\n      }\n    }\n  }\n}';
      rulesModal.hidden = false;
    });
}

document.getElementById("btnShowRules")?.addEventListener("click", openRulesModal);
document.getElementById("rulesCloseBtn")?.addEventListener("click", () => { rulesModal.hidden = true; });
document.getElementById("btnCopyUid")?.addEventListener("click", async () => {
  if (!session?.uid) return;
  try {
    await navigator.clipboard.writeText(session.uid);
    showToast("UID를 복사했습니다");
  } catch {}
});
document.getElementById("btnCopyRules")?.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(rulesPreview.value);
    showToast("보안 규칙 전체를 복사했습니다");
  } catch {}
});

tabContent.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;
  if (!id) return;

  try {
    if (act === "preview-map") {
      toggleInlineMiniMap(btn);
      return;
    } else if (act === "close-mini-map") {
      const itemEl = btn.closest(".adm-item");
      itemEl?.querySelector(".adm-mini-map-wrap")?.remove();
      const mapBtn = itemEl?.querySelector('[data-act="preview-map"]');
      if (mapBtn) mapBtn.textContent = "지도 앱";
      return;
    } else if (act === "toggle-visitor-detail") {
      const box = btn.closest(".adm-item")?.querySelector('[data-detail-for="vis:' + CSS.escape(id) + '"]');
      if (box) {
        box.hidden = !box.hidden;
        btn.textContent = box.hidden ? "상세 정보" : "접기";
      }
      return;
    } else if (act === "toggle-log-detail") {
      const box = btn.closest(".adm-item")?.querySelector('[data-detail-for="log:' + CSS.escape(id) + '"]');
      if (box) {
        box.hidden = !box.hidden;
        btn.textContent = box.hidden ? "상세 로그" : "접기";
      }
      return;
    } else if (act === "hide") {
      await adminWrite("admin_hidden/" + encodeURIComponent(id), "PUT", true);
      if (!fbState.admin_hidden) fbState.admin_hidden = {};
      fbState.admin_hidden[id] = true;
      await resolveReportItem(id, "전역 숨김됨");
      showToast("전역 숨김 처리하고 해결 목록으로 옮겼습니다");
      renderDashboard();
    } else if (act === "unhide") {
      await adminWrite("admin_hidden/" + encodeURIComponent(id), "DELETE");
      if (fbState.admin_hidden) delete fbState.admin_hidden[id];
      showToast("전역 숨김을 해제했습니다");
      renderDashboard();
    } else if (act === "clear-report") {
      armOrConfirm("clear:" + id, async () => {
        await resolveReportItem(id, "신고 확인 완료");
        showToast("해결 목록으로 옮겼습니다");
        renderDashboard();
      });
    } else if (act === "del-resolved") {
      await adminWrite("resolved_reports/" + encodeURIComponent(id), "DELETE");
      if (fbState.resolved_reports) delete fbState.resolved_reports[id];
      showToast("해결 기록을 지웠습니다");
      renderDashboard();
    } else if (act === "edit-custom") {
      openEditModal(id);
    } else if (act === "del-custom") {
      armOrConfirm("del:" + id, async () => {
        await resolveReportItem(id, "영구 삭제됨");
        await Promise.all([
          adminWrite("custom/" + encodeURIComponent(id), "DELETE"),
          adminWrite("anchors/" + encodeURIComponent(id), "DELETE"),
          adminWrite("cfgs/" + encodeURIComponent(id), "DELETE"),
          adminWrite("positions/" + encodeURIComponent(id), "DELETE"),
        ]);
        if (fbState.custom) delete fbState.custom[id];
        if (fbState.anchors) delete fbState.anchors[id];
        if (fbState.cfgs) delete fbState.cfgs[id];
        showToast("영구 삭제하고 해결 목록으로 옮겼습니다");
        renderDashboard();
      });
    } else if (act === "reset-manual") {
      armOrConfirm("reset:" + id, async () => {
        await Promise.all([
          adminWrite("anchors/" + encodeURIComponent(id), "DELETE"),
          adminWrite("cfgs/" + encodeURIComponent(id), "DELETE"),
        ]);
        if (fbState.anchors) delete fbState.anchors[id];
        if (fbState.cfgs) delete fbState.cfgs[id];
        showToast("수동 시간을 초기화했습니다");
        renderDashboard();
      });
    } else if (act === "del-learned") {
      const [region, lid, slot] = id.split("|");
      await adminWrite("learned_cycles/" + encodeURIComponent(region) + "/" + encodeURIComponent(lid) + "/" + encodeURIComponent(slot), "DELETE");
      if (fbState.learned_cycles?.[region]?.[lid]) delete fbState.learned_cycles[region][lid][slot];
      showToast("학습 캐시를 삭제했습니다");
      renderDashboard();
    } else if (act === "test-seoul-api") {
      showToast("서울 API 조회 중…");
      const r = await fetch(SIGNAL_RELAY + "/seoul?itstId=" + encodeURIComponent(id));
      if (!r.ok) {
        const j = await r.json().catch(() => null);
        showToast("API 오류: " + (j?.status || r.status));
        return;
      }
      const arr = await r.json();
      showToast(Array.isArray(arr) && arr.length ? "서울 API 응답 정상 (데이터 수신)" : "응답 비어 있음");
    } else if (act === "revert-log") {
      const log = fbState.audit_logs?.[id];
      if (!log) return;
      await revertAuditEntry(id, log);
      showToast("해당 변경을 이전 상태로 되돌렸습니다");
      await loadAllData();
    } else if (act === "revert-user") {
      armOrConfirm("revuser:" + id, async () => {
        const entries = Object.entries(fbState.audit_logs || {})
          .filter(([, l]) => l && (userGroupKey(l.deviceId, l.ip) === id || l.deviceId === id))
          .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
        for (const [logId, log] of entries) {
          await revertAuditEntry(logId, log);
        }
        showToast(entries.length + "건의 수정을 모두 되돌렸습니다");
        await loadAllData();
      });
    } else if (act === "block-dev") {
      const [devId, label, ip] = id.split("|");
      const rec = { label: label || "", ip: ip || null, at: Date.now() };
      await adminWrite("blocked_devices/" + encodeURIComponent(devId), "PUT", rec);
      if (!fbState.blocked_devices) fbState.blocked_devices = {};
      fbState.blocked_devices[devId] = rec;
      showToast("기기를 차단했습니다: " + devId);
      renderDashboard();
    } else if (act === "unblock-dev") {
      await adminWrite("blocked_devices/" + encodeURIComponent(id), "DELETE");
      if (fbState.blocked_devices) delete fbState.blocked_devices[id];
      showToast("기기 차단을 해제했습니다");
      renderDashboard();
    } else if (act === "block-ip") {
      const key = ipToKey(id);
      const rec = { ip: id, at: Date.now() };
      await adminWrite("blocked_ips/" + encodeURIComponent(key), "PUT", rec);
      if (!fbState.blocked_ips) fbState.blocked_ips = {};
      fbState.blocked_ips[key] = rec;
      showToast("IP를 차단했습니다: " + id);
      renderDashboard();
    } else if (act === "unblock-ip") {
      await adminWrite("blocked_ips/" + encodeURIComponent(id), "DELETE");
      if (fbState.blocked_ips) delete fbState.blocked_ips[id];
      showToast("IP 차단을 해제했습니다");
      renderDashboard();
    } else if (act === "filter-user") {
      selectedUserFilter = id;
      activeSection = "users";
      activeTab = "users";
      activeFilter = "logs";
      renderSectionChrome();
      renderFilterChips();
      renderTab();
    } else if (act === "map-user") {
      selectedUserFilter = id;
      activeSection = "map";
      activeTab = "map";
      activeFilter = "user_activity";
      renderSectionChrome();
      renderFilterChips();
      renderTab();
    } else if (act === "set-alias") {
      const [devId, label, ip] = id.split("|");
      aliasDevId.value = devId;
      aliasDevInfo.textContent = devId + (label ? " · " + label : "") + (ip ? " · IP " + ip : "");
      aliasInput.value = getUserAlias(devId);
      aliasModal.hidden = false;
      aliasInput.focus();
    }
  } catch (err) {
    showToast(err.message || "작업 실패");
  }
});

aliasForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const devId = aliasDevId.value;
  if (!devId) return;
  const alias = aliasInput.value.trim();
  try {
    if (!alias) {
      await adminWrite("user_aliases/" + encodeURIComponent(devId), "DELETE");
      if (fbState.user_aliases) delete fbState.user_aliases[devId];
      showToast("별명을 삭제했습니다");
    } else {
      const rec = { alias, updatedAt: Date.now() };
      await adminWrite("user_aliases/" + encodeURIComponent(devId), "PUT", rec);
      if (!fbState.user_aliases) fbState.user_aliases = {};
      fbState.user_aliases[devId] = rec;
      showToast("별명을 저장했습니다: " + alias);
    }
    aliasModal.hidden = true;
    renderTab();
  } catch (err) {
    showToast(err.message || "별명 저장 실패");
  }
});

document.getElementById("aliasCloseBtn")?.addEventListener("click", () => { aliasModal.hidden = true; });
document.getElementById("aliasCancelBtn")?.addEventListener("click", () => { aliasModal.hidden = true; });

admFilterChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  activeFilter = btn.dataset.filter;
  renderFilterChips();
  renderTab();
});

function syncAuthUI() {
  const authed = !!(session && session.idToken && session.uid);
  loginSection.hidden = authed;
  dashSection.hidden = !authed;
  ahUserBox.hidden = !authed;
  if (authed) {
    ahUserInfo.textContent = (session.email || "") + " (" + session.uid.slice(0, 8) + "…)";
    loadAllData();
  } else {
    if (apiKey) inpApiKey.value = apiKey;
  }
}

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  const key = inpApiKey.value.trim();
  const email = inpEmail.value.trim();
  const pw = inpPassword.value;
  if (!key || !email || !pw) return;

  const btn = document.getElementById("btnLoginSubmit");
  btn.disabled = true;
  btn.textContent = "로그인 중…";
  try {
    const s = await signInWithPassword(key, email, pw);
    saveApiKey(key);
    saveSession(s);
    inpPassword.value = "";
    syncAuthUI();
    showToast("운영자 로그인 완료");
  } catch (err) {
    loginError.textContent = err.message || "로그인에 실패했습니다";
    loginError.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "로그인";
  }
});

document.getElementById("btnLogout")?.addEventListener("click", () => {
  saveSession(null);
  syncAuthUI();
  showToast("로그아웃했습니다");
});

document.getElementById("btnRefreshData")?.addEventListener("click", () => {
  loadAllData().then(() => showToast("최신 데이터를 불러왔습니다"));
});

document.querySelectorAll(".ops-nav-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    activeSection = btn.dataset.section || "inbox";
    const sec = SECTIONS[activeSection] || SECTIONS.inbox;
    if (sec.subtabs.length) {
      activeTab = sec.subtabs[0].tab;
      activeFilter = sec.subtabs[0].filter || "all";
    } else {
      activeTab = activeSection;
      activeFilter = activeTab === "map" ? "reported" : "all";
    }
    armedActionKey = null;
    renderSectionChrome();
    renderFilterChips();
    renderTab();
  });
});

subtabBar?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-st-idx]");
  if (!btn) return;
  const sec = SECTIONS[activeSection];
  const st = sec?.subtabs?.[Number(btn.dataset.stIdx)];
  if (!st) return;
  activeTab = st.tab;
  activeFilter = st.filter || "all";
  armedActionKey = null;
  renderSectionChrome();
  renderFilterChips();
  renderTab();
});

admSearch.addEventListener("input", () => {
  searchQuery = admSearch.value.trim();
  renderTab();
});

syncAuthUI();
