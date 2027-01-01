import { DATA_URLS, FB_ROOT, FB_STATE_BASE } from "./config.js";

const LS_ADMIN_API_KEY = "sig_admin_fb_api_key";
const LS_ADMIN_SESSION = "sig_admin_fb_session";

let session = loadSession();
let apiKey = loadApiKey();
let fbState = {};
let catalogById = new Map();
let activeTab = "reports";
let searchQuery = "";
let toastTimer = null;

const loginSection = document.getElementById("loginSection");
const dashSection = document.getElementById("dashSection");
const ahUserBox = document.getElementById("ahUserBox");
const ahUserInfo = document.getElementById("ahUserInfo");
const loginForm = document.getElementById("loginForm");
const loginError = document.getElementById("loginError");
const inpApiKey = document.getElementById("inpApiKey");
const inpEmail = document.getElementById("inpEmail");
const inpPassword = document.getElementById("inpPassword");
const statsGrid = document.getElementById("statsGrid");
const tabContent = document.getElementById("tabContent");
const admSearch = document.getElementById("admSearch");
const admToast = document.getElementById("admToast");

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

async function loadAllData() {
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
    '<div class="stat-card"><div class="stat-label">오류(틀려요) 신고</div><div class="stat-val danger">' + badFeedbackCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">직접 등록 신호등</div><div class="stat-val">' + customCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">전역 숨김</div><div class="stat-val">' + hiddenCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">서울 학습 캐시</div><div class="stat-val ok">' + learnedCount + '</div></div>' +
    '<div class="stat-card"><div class="stat-label">수동 동기화(anchors)</div><div class="stat-val">' + Object.keys(anchors).length + '</div></div>';

  renderTab();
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
    });
  }
  rows.sort((a, b) => (b.mCnt * 3 + b.badCnt * 2 - a.mCnt * 3 - a.badCnt * 2) || (b.at - a.at));

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">처리할 신고·제보 내역이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => (
    '<div class="adm-item">' +
      '<div class="adm-item-main">' +
        '<div class="adm-item-title">' +
          '<span class="adm-badge">' + escapeHtml(r.meta.region) + '</span>' +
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
        '<button type="button" class="adm-btn danger" data-act="clear-report" data-id="' + escapeHtml(r.id) + '">신고 초기화</button>' +
      '</div>' +
    '</div>'
  )).join("");
}

function renderCustomTab() {
  const custom = fbState.custom || {};
  const rows = Object.entries(custom)
    .map(([id, cw]) => ({ id, cw, meta: resolveMeta(id) }))
    .filter(r => r.cw && matchesQuery(r.id, r.meta));

  if (!rows.length) {
    tabContent.innerHTML = '<div class="adm-empty">직접 등록된 신호등이 없습니다.</div>';
    return;
  }

  tabContent.innerHTML = rows.map(r => (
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
        '<button type="button" class="adm-btn" data-act="edit-custom" data-id="' + escapeHtml(r.id) + '">이름·동 수정</button>' +
        '<button type="button" class="adm-btn danger" data-act="del-custom" data-id="' + escapeHtml(r.id) + '">영구 삭제</button>' +
      '</div>' +
    '</div>'
  )).join("");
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

  tabContent.innerHTML = rows.slice(0, 100).map(r => (
    '<div class="adm-item">' +
      '<div class="adm-item-main">' +
        '<div class="adm-item-title">' +
          '<span class="adm-badge">' + escapeHtml(r.meta.region) + '</span>' +
          '<span>' + escapeHtml(r.meta.name) + '</span>' +
          (r.c ? '<span class="adm-badge ok">빨강 ' + r.c.red + '초 / 초록 ' + r.c.green + '초</span>' : '') +
        '</div>' +
        '<div class="adm-item-sub">ID: ' + escapeHtml(r.id) + ' · 최근 동기화 ' + fmtDate(r.at) + '</div>' +
      '</div>' +
      '<div class="adm-item-actions">' +
        mapLinkHtml(r.meta) +
        '<button type="button" class="adm-btn danger" data-act="reset-manual" data-id="' + escapeHtml(r.id) + '">수동 시간 초기화</button>' +
      '</div>' +
    '</div>'
  )).join("");
}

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
      if (!confirm("해당 신고/피드백 기록을 초기화할까요?")) return;
      await Promise.all([
        adminWrite("missing_reports/" + encodeURIComponent(id), "DELETE"),
        adminWrite("feedback/" + encodeURIComponent(id), "DELETE"),
      ]);
      if (fbState.missing_reports) delete fbState.missing_reports[id];
      if (fbState.feedback) delete fbState.feedback[id];
      showToast("신고 내역을 초기화했습니다");
      renderDashboard();
    } else if (act === "edit-custom") {
      const cur = fbState.custom?.[id];
      if (!cur) return;
      const newName = prompt("새 신호등 이름:", cur.name || "");
      if (newName === null || !newName.trim()) return;
      const newDong = prompt("동/설명:", cur.dong || "");
      if (newDong === null) return;
      const updated = { ...cur, name: newName.trim(), dong: newDong.trim() };
      await adminWrite("custom/" + encodeURIComponent(id), "PUT", updated);
      fbState.custom[id] = updated;
      showToast("신호등 정보를 수정했습니다");
      renderDashboard();
    } else if (act === "del-custom") {
      if (!confirm("이 직접 등록 신호등을 영구 삭제할까요?")) return;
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
    } else if (act === "reset-manual") {
      if (!confirm("수동 측정 시간(anchor/cfg)을 초기화할까요?")) return;
      await Promise.all([
        adminWrite("anchors/" + encodeURIComponent(id), "DELETE"),
        adminWrite("cfgs/" + encodeURIComponent(id), "DELETE"),
      ]);
      if (fbState.anchors) delete fbState.anchors[id];
      if (fbState.cfgs) delete fbState.cfgs[id];
      showToast("수동 시간을 초기화했습니다");
      renderDashboard();
    }
  } catch (err) {
    showToast(err.message || "작업 실패");
  }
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
    showToast("관리자 로그인 완료");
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

document.getElementById("btnCopyUid")?.addEventListener("click", async () => {
  if (!session?.uid) return;
  try {
    await navigator.clipboard.writeText(session.uid);
    showToast("UID 복사됨: " + session.uid);
  } catch {
    prompt("내 관리자 UID:", session.uid);
  }
});

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b === btn));
    activeTab = btn.dataset.tab;
    renderTab();
  });
});

admSearch.addEventListener("input", () => {
  searchQuery = admSearch.value.trim();
  renderTab();
});

syncAuthUI();
