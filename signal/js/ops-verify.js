import { DATA_URLS, DIRS, FB_STATE_BASE, SIGNAL_RELAY, TOD_LABELS } from "./config.js";
import {
  extractSeoulSignals,
  extractUlsanSignals,
  fmtAgeSec,
  getTodSlot,
} from "./signal-engine.js";

const LS_ADMIN_SESSION = "sig_admin_fb_session";

function loadSession() {
  try {
    const raw = localStorage.getItem(LS_ADMIN_SESSION);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const session = loadSession();
const vAuthGate = document.getElementById("vAuthGate");
const vMain = document.getElementById("vMain");
const vRegion = document.getElementById("vRegion");
const vSearch = document.getElementById("vSearch");
const vQuickLearned = document.getElementById("vQuickLearned");
const vPickedCard = document.getElementById("vPickedCard");
const vCompareResult = document.getElementById("vCompareResult");
const admToast = document.getElementById("admToast");

let seoulMap = [];
let ulsanMap = [];
let fbState = {};
let selected = null;
let toastTimer = null;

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

function phaseLabel(p) {
  if (p === "green") return "초록";
  if (p === "yellow") return "노랑";
  if (p === "red") return "빨강";
  return "미확인";
}

function phaseBadgeClass(p) {
  if (p === "green") return "ok";
  if (p === "yellow") return "warn";
  if (p === "red") return "danger";
  return "";
}

function getLearnedRec(region, id) {
  const slot = getTodSlot();
  const a = fbState.learned_cycles?.[region]?.[id]?.[slot];
  const b = fbState.state?.learned_cycles?.[region]?.[id]?.[slot];
  if (a && b) return (a.at || 0) >= (b.at || 0) ? a : b;
  return a || b || null;
}

async function init() {
  if (!session || !session.idToken || !session.uid) {
    vAuthGate.hidden = false;
    vMain.hidden = true;
    return;
  }
  vAuthGate.hidden = true;
  vMain.hidden = false;

  const [stateRes, sArr, uArr] = await Promise.all([
    fetch(FB_STATE_BASE + ".json").then(r => (r.ok ? r.json() : {})).catch(() => ({})),
    fetch(DATA_URLS.seoul).then(r => (r.ok ? r.json() : [])).catch(() => []),
    fetch(DATA_URLS.ulsan).then(r => (r.ok ? r.json() : [])).catch(() => []),
  ]);
  fbState = stateRes || {};
  seoulMap = Array.isArray(sArr) ? sArr : [];
  ulsanMap = Array.isArray(uArr) ? uArr : [];

  renderCandidateList();
}

function renderCandidateList() {
  const rg = vRegion.value;
  const q = vSearch.value.trim().toLowerCase();
  const list = rg === "seoul" ? seoulMap : ulsanMap;
  const slot = getTodSlot();

  // Prioritize intersections that have a learned cycle in the current slot
  const candidates = [];
  for (const ix of list) {
    const id = String(rg === "seoul" ? ix.id : ix.crsrdId);
    const name = rg === "seoul" ? (ix.name || "") : (ix.crsrdNm || "");
    if (q && !name.toLowerCase().includes(q) && !id.toLowerCase().includes(q)) continue;
    const learned = getLearnedRec(rg, id);
    candidates.push({ region: rg, id, name, lat: ix.lat, lng: ix.lng, learned });
    if (q && candidates.length >= 25) break;
  }

  const withLearned = candidates
    .filter(c => c.learned)
    .sort((a, b) => (b.learned.at || 0) - (a.learned.at || 0));
  const shown = q ? candidates.slice(0, 12) : withLearned.slice(0, 12);

  if (!shown.length) {
    vQuickLearned.innerHTML = '<span class="ah-sub">현재 시간대(' + (TOD_LABELS[slot] || slot) + ') 학습 교차로가 없거나 검색 결과가 없습니다. 이름/ID를 입력해 검색해 보세요.</span>';
    return;
  }

  vQuickLearned.innerHTML = shown.map(c => (
    '<button type="button" class="fchip' + (selected?.id === c.id ? " active" : "") + '" data-pick="' + escapeHtml(c.id) + '">' +
      escapeHtml(c.name || c.id) + (c.learned ? " ★" : "") +
    '</button>'
  )).join("");

  vQuickLearned.querySelectorAll("[data-pick]").forEach(btn => {
    btn.addEventListener("click", () => {
      const hit = shown.find(c => c.id === btn.dataset.pick);
      if (!hit) return;
      selected = hit;
      renderCandidateList();
      renderPicked();
    });
  });
}

function renderPicked() {
  if (!selected) {
    vPickedCard.hidden = true;
    return;
  }
  const now = Date.now();
  const learned = getLearnedRec(selected.region, selected.id);
  vPickedCard.hidden = false;
  vPickedCard.innerHTML =
    '<div class="adm-item" style="border:0;padding:0;background:transparent;">' +
      '<div class="adm-item-main">' +
        '<div class="adm-item-title">' +
          '<span class="adm-badge sky">' + (selected.region === "seoul" ? "서울" : "울산") + '</span>' +
          '<span>' + escapeHtml(selected.name) + '</span>' +
          (learned ? '<span class="adm-badge ok">학습 기록 있음 (' + fmtAgeSec(learned.at, now) + ')</span>' : '<span class="adm-badge">학습 기록 없음</span>') +
        '</div>' +
        '<div class="adm-item-sub">ID: ' + escapeHtml(selected.id) + ' · (' + selected.lat + ', ' + selected.lng + ')</div>' +
      '</div>' +
      '<div class="adm-item-actions">' +
        '<button type="button" class="adm-btn primary" id="vRunCompareBtn">실시간 API 재조회 및 정확도 비교</button>' +
      '</div>' +
    '</div>';

  document.getElementById("vRunCompareBtn")?.addEventListener("click", runComparison);
}

async function runComparison() {
  if (!selected) return;
  const btn = document.getElementById("vRunCompareBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "API 조회 중…";
  }

  const now = Date.now();
  const learned = getLearnedRec(selected.region, selected.id);
  const predExt = selected.region === "seoul"
    ? extractSeoulSignals(null, learned, now)
    : extractUlsanSignals(null, null, 0, learned, now);
  const predByKey = new Map(predExt.signals.map(s => [s.key, s]));

  try {
    let liveExt;
    if (selected.region === "seoul") {
      const r = await fetch(SIGNAL_RELAY + "/seoul?itstId=" + encodeURIComponent(selected.id));
      if (!r.ok) {
        const j = await r.json().catch(() => null);
        throw new Error("서울 API 오류: HTTP " + (j?.status || r.status));
      }
      const arr = await r.json();
      const item = Array.isArray(arr) && arr.length ? arr[0] : null;
      if (!item) throw new Error("서울 API 응답이 비어 있습니다");
      liveExt = extractSeoulSignals({ item, fetchedAt: Date.now() }, null, Date.now());
    } else {
      const r = await fetch(SIGNAL_RELAY + "/live?stdgCd=3100000000");
      if (!r.ok) throw new Error("울산 API 오류: HTTP " + r.status);
      const j = await r.json();
      const rawItems = j?.body?.items?.item || [];
      const arr = Array.isArray(rawItems) ? rawItems : [rawItems];
      const item = arr.find(it => String(it?.crsrdId) === selected.id);
      if (!item) throw new Error("울산 API 응답에서 해당 교차로를 찾지 못했습니다");
      liveExt = extractUlsanSignals(item, null, Date.now(), null, Date.now());
    }

    const liveByKey = new Map(liveExt.signals.map(s => [s.key, s]));
    const allKeys = Array.from(new Set([...predByKey.keys(), ...liveByKey.keys()]));

    let matchCount = 0;
    let comparableCount = 0;
    let maxDiff = 0;

    const rowsHtml = allKeys.map(k => {
      const p = predByKey.get(k);
      const l = liveByKey.get(k);
      const dirObj = (l || p)?.dir || { short: k };
      const kindLabel = (l || p)?.label || "";

      let diffBadge = '<span class="adm-badge">비교 불가</span>';
      if (p && l) {
        comparableCount++;
        const samePhase = p.phase === l.phase;
        const diffSec = (p.sec != null && l.sec != null) ? Math.abs(p.sec - l.sec) : null;
        if (samePhase) matchCount++;
        if (diffSec != null && diffSec > maxDiff) maxDiff = diffSec;
        diffBadge = samePhase
          ? '<span class="adm-badge ok">색 일치' + (diffSec != null ? ' · 오차 ' + diffSec + '초' : '') + '</span>'
          : '<span class="adm-badge danger">색 불일치 (예측:' + phaseLabel(p.phase) + ' vs 실제:' + phaseLabel(l.phase) + ')</span>';
      }

      return (
        '<div class="adm-item">' +
          '<div class="adm-item-main">' +
            '<div class="adm-item-title">' +
              '<span>' + escapeHtml(dirObj.short + " " + kindLabel) + '</span>' +
              diffBadge +
            '</div>' +
            '<div class="adm-item-sub">' +
              '학습 예측: ' + (p ? phaseLabel(p.phase) + ' ' + (p.sec ?? '—') + '초' : '없음') +
              ' · 실시간 API: ' + (l ? phaseLabel(l.phase) + ' ' + (l.sec ?? '—') + '초' : '없음') +
            '</div>' +
          '</div>' +
        '</div>'
      );
    }).join("");

    const summaryHtml =
      '<div class="learn-card" style="margin-bottom:4px;">' +
        '<div class="learn-card-head">' +
          '<span>검증 결과 요약</span>' +
          '<span class="adm-badge ' + (comparableCount && matchCount === comparableCount ? "ok" : "warn") + '">' +
            (comparableCount ? ('색 일치 ' + matchCount + ' / ' + comparableCount + ' · 최대 오차 ' + maxDiff + '초') : '신규 실시간 데이터') +
          '</span>' +
        '</div>' +
        '<div class="learn-card-sub">방향 ' + allKeys.length + '개 비교 완료 (' + new Date().toLocaleTimeString("ko-KR") + ')</div>' +
      '</div>';

    vCompareResult.innerHTML = summaryHtml + rowsHtml;
    showToast("정확도 비교 완료");
  } catch (err) {
    vCompareResult.innerHTML = '<div class="adm-empty">' + escapeHtml(err.message || "비교 실패") + '</div>';
    showToast(err.message || "조회 실패");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "실시간 API 재조회 및 정확도 비교";
    }
  }
}

vRegion.addEventListener("change", () => {
  selected = null;
  vPickedCard.hidden = true;
  vCompareResult.innerHTML = "";
  renderCandidateList();
});

vSearch.addEventListener("input", renderCandidateList);

init();
