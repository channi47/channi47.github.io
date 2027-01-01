import { DATA_URLS, FB_STATE_BASE, SIGNAL_RELAY } from "./config.js";

const LS_ADMIN_API_KEY = "sig_admin_fb_api_key";
const LS_ADMIN_SESSION = "sig_admin_fb_session";

let session = loadSession();
let apiKey = loadApiKey();
let fbState = {};
let catalogById = new Map();
let activeTab = "reports";
let activeFilter = "all";
let searchQuery = "";
let armedActionKey = null;
let armedTimer = null;
let toastTimer = null;

const loginSection = document.getElementById("loginSection");
const dashSection = document.getElementById("dashSection");
const ahUserBox = document.getElementById("ahUserBox");
const ahUserInfo = document.getElementById("ahUserInfo");
const ahApiStatus = document.getElementById("ahApiStatus");
const loginForm = document.getElementById("loginForm");
const loginError = document.getElementById("loginError");
const inpApiKey = document.getElementById("inpApiKey");
const inpEmail = document.getElementById("inpEmail");
const inpPassword = document.getElementById("inpPassword");
const statsGrid = document.getElementById("statsGrid");
const tabContent = document.getElementById("tabContent");
const admSearch = document.getElementById("admSearch");
const admFilterChips = document.getElementById("admFilterChips");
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

function fmtDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return (d.getMonth() + 1) + "/" + d.getDate() + " " +
    String(d.getHours()).padStart(2, "0") + ":" +
    String(d.getMinutes()).padStart(2, "0");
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
  if (!r.ok) {
    throw new Error(j?.error?.message || "로그인에 실패했습니다");
  }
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
  for (const ix of (Array.isArray(seoulRes) ? seoulRes : [])) {
    if (ix && ix.id) {
      const rec = { region: "서울", name: ix.name || ("서울 " + ix.id), sub: "ID " + ix.id, lat: ix.lat, lng: ix.lng };
      catalogById.set(String(ix.id), rec);
      catalogById.set("seoul_" + ix.id, rec);
    }
  }
  for (const ix of (Array.isArray(ulsanRes) ? ulsanRes : [])) {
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
  const url = "./?lat=" + encodeURIComponent(meta.lat) + "&lng=" + encodeURIComponent(meta.lng) + "&lv=3";
  return '<a href="' + url + '" target="_blank" rel="noopener" class="adm-btn ghost" style="text-decoration:none;">지도 보기</a>';
}

function armOrConfirm(key, labelDefault, labelArmed, fn) {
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

function renderDashboard() {
  const missing = fbState.missing_reports || {};
  const feedback = fbState.feedback || {};
  const custom = fbState.custom || {};
  const adminHidden = fbState.admin_hidden || {};
  const anchors = fbState.anchors || {};
  const learnedSeoul = fbState.learned_cycles?.seoul || fbState.state?.learned_cycles?.seoul || {};

  const missingCount = Object.keys(missing).length;
  const badFeedbackCount = Object.values(feedback).filter(v => (v?.bad || 0) > 0).length;
  const customCount = Object.keys(custom).length;
  const hiddenCount = Object.keys(adminHidden).filter(k => adminHidden[k]).length;
  const learnedCount = Object.keys(learnedSeoul).length;

  statsGrid.innerHTML =
    '<div class="stat-card"><div class="stat-label">없음 제보</div><div class="stat-val warn">' + missingCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">오류(틀려요)</div><div class="stat-val danger">' + badFeedbackCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">직접 등록</div><div class="stat-val">' + customCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">전역 숨김</div><div class="stat-val">' + hiddenCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">서울 학습 캐시</div><div class="stat-val ok">' + learnedCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">수동 동기화</div><div class="stat-val">' + Object.keys(anchors).length + '</div></div>';

  renderFilterChips();
  renderTab();
}

function renderFilterChips() {
  let chips = [];
  if (activeTab === "reports") {
    chips = [
      { k: "all", label: "전체" },
      { k: "urgent", label: "긴급 (2건 이상)" },
      { k: "missing", label: "없음 제보만" },
      { k: "bad", label: "틀려요만" },
    ];
  } else if (activeTab === "custom") {
    chips = [
      { k: "all", label: "전체" },
      { k: "ped", label: "보행만" },
      { k: "car", label: "차량만" },
    ];
  }
  if (!chips.length) {
    admFilterChips.innerHTML = "";
    return;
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
  if (activeTab === "reports") renderReportsTab();
  else if (activeTab === "custom") renderCustomTab();
  else if (activeTab === "hidden") renderHiddenTab();
  else renderManualTab();
}

function renderReportsTab() {
  const missing = fbState.missing_reports || {};
  const feedback = fbState.feedback || {};
  const adminHidden = fbState.admin_hidden || {};

  const ids = new Set([...Object.keys(missing), ...Object.keys(feedback)]);
  const rows = [];
  for (const id of ids) {
    const m = missing[id] || null;
    const f = feedback[id] || null;
    const mCnt = Number(m?.count) || 0;
    const badCnt = Number(f?.bad) || 0;
    const okCnt = Number(f?.ok) || 0;
    if (!mCnt && !badCnt && !okCnt) continue;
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

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">조건에 맞는 신고·제보 내역이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => {
    const clearKey = "clear:" + r.id;
    const isArmed = armedActionKey === clearKey;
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
          '<button type="button" class="adm-btn ' + (isArmed ? "armed" : "danger") + '" data-act="clear-report" data-id="' + escapeHtml(r.id) + '">' +
            (isArmed ? "확인: 초기화" : "신고 초기화") +
          '</button>' +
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
          '</div>' +
          '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + ' · ' + escapeHtml(r.cw.dong || "") + ' · (' + r.cw.lat + ', ' + r.cw.lon + ')</div>' +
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
    if (act === "hide") {
      await adminWrite("admin_hidden/" + encodeURIComponent(id), "PUT", true);
      if (!fbState.admin_hidden) fbState.admin_hidden = {};
      fbState.admin_hidden[id] = true;
      showToast("전역 숨김 처리했습니다");
      renderDashboard();
    } else if (act === "unhide") {
      await adminWrite("admin_hidden/" + encodeURIComponent(id), "DELETE");
      if (fbState.admin_hidden) delete fbState.admin_hidden[id];
      showToast("전역 숨김을 해제했습니다");
      renderDashboard();
    } else if (act === "clear-report") {
      armOrConfirm("clear:" + id, "신고 초기화", "확인: 초기화", async () => {
        await Promise.all([
          adminWrite("missing_reports/" + encodeURIComponent(id), "DELETE"),
          adminWrite("feedback/" + encodeURIComponent(id), "DELETE"),
        ]);
        if (fbState.missing_reports) delete fbState.missing_reports[id];
        if (fbState.feedback) delete fbState.feedback[id];
        showToast("신고 내역을 초기화했습니다");
        renderDashboard();
      });
    } else if (act === "edit-custom") {
      openEditModal(id);
    } else if (act === "del-custom") {
      armOrConfirm("del:" + id, "영구 삭제", "확인: 영구 삭제", async () => {
        await Promise.all([
          adminWrite("custom/" + encodeURIComponent(id), "DELETE"),
          adminWrite("anchors/" + encodeURIComponent(id), "DELETE"),
          adminWrite("cfgs/" + encodeURIComponent(id), "DELETE"),
          adminWrite("positions/" + encodeURIComponent(id), "DELETE"),
        ]);
        if (fbState.custom) delete fbState.custom[id];
        if (fbState.anchors) delete fbState.anchors[id];
        if (fbState.cfgs) delete fbState.cfgs[id];
        showToast("직접 등록 신호등을 삭제했습니다");
        renderDashboard();
      });
    } else if (act === "reset-manual") {
      armOrConfirm("reset:" + id, "수동 시간 초기화", "확인: 초기화", async () => {
        await Promise.all([
          adminWrite("anchors/" + encodeURIComponent(id), "DELETE"),
          adminWrite("cfgs/" + encodeURIComponent(id), "DELETE"),
        ]);
        if (fbState.anchors) delete fbState.anchors[id];
        if (fbState.cfgs) delete fbState.cfgs[id];
        showToast("수동 시간을 초기화했습니다");
        renderDashboard();
      });
    }
  } catch (err) {
    showToast(err.message || "작업 실패");
  }
});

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

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b === btn));
    activeTab = btn.dataset.tab;
    activeFilter = "all";
    armedActionKey = null;
    renderFilterChips();
    renderTab();
  });
});

admSearch.addEventListener("input", () => {
  searchQuery = admSearch.value.trim();
  renderTab();
});

syncAuthUI();
