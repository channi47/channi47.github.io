import {
  DIRS,
  PHASE_COLORS,
  REGIONS,
  SEOUL_DAILY_QUOTA,
  SEOUL_SHEET_POLL_MS,
  TOD_LABELS,
} from "../config.js";
import {
  copyAnchorToMembers,
  getCwGeometry,
  getGroupMembers,
  getManualStateForCw,
  loadAnchor,
  loadCfg,
  loadGroups,
  loadHiddenSet,
  loadTodForId,
  resetSignal,
  saveAnchor,
  saveCfg,
  saveGroupsMap,
  saveHiddenSet,
} from "../api/firebase.js";
import { fetchSeoulLive, pollUlsanLive } from "../api/relay.js";
import { buildShareUrl } from "../map/kakao-map.js";
import { arrowSvg } from "../map/renderer.js";
import {
  computeWalkAdvice,
  distMeters,
  extractSeoulSignals,
  extractUlsanSignals,
  fmtCalTime,
  fmtMMSS,
  fmtSec,
  getCarDriveDeg,
  getTodSlot,
} from "../signal-engine.js";
import { store } from "../state.js";
import {
  clearSignalAlert,
  evaluateSignalAlert,
  isAlertActiveFor,
  toggleSignalAlert,
} from "./alerts.js";

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const PED_SVG_RED =
  '<svg class="led-svg" viewBox="0 0 64 80" aria-hidden="true">' +
    '<g fill="currentColor">' +
      '<circle cx="32" cy="14" r="7.5"/><rect x="23" y="25" width="18" height="23" rx="6"/>' +
      '<rect x="16" y="27" width="6" height="21" rx="3"/><rect x="42" y="27" width="6" height="21" rx="3"/>' +
      '<rect x="24" y="48" width="6.5" height="22" rx="3.2"/><rect x="33.5" y="48" width="6.5" height="22" rx="3.2"/>' +
    '</g>' +
  '</svg>';

const PED_SVG_GREEN =
  '<svg class="led-svg" viewBox="0 0 64 80" aria-hidden="true">' +
    '<g fill="currentColor">' +
      '<circle cx="35" cy="13" r="7"/><path d="M29 24 L40 24 L43 44 L31 46 Z"/>' +
      '<path d="M30 26 L18 35" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>' +
      '<path d="M40 27 L50 38" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>' +
      '<path d="M32 45 L21 68" stroke="currentColor" stroke-width="7" stroke-linecap="round"/>' +
      '<path d="M40 44 L47 67" stroke="currentColor" stroke-width="7" stroke-linecap="round"/>' +
    '</g>' +
  '</svg>';

function bigCarSvg(kind, dirKey) {
  const deg = getCarDriveDeg(dirKey);
  if (kind === "lt") {
    return (
      '<svg class="led-svg car" viewBox="0 0 32 32" aria-hidden="true" style="transform:rotate(' + deg + 'deg);">' +
        '<path d="M22 27V16c0-3.3-2.7-6-6-6H6M6 10l6-5.5M6 10l6 5.5" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
      '</svg>'
    );
  }
  if (kind === "ut") {
    return (
      '<svg class="led-svg car" viewBox="0 0 32 32" aria-hidden="true" style="transform:rotate(' + deg + 'deg);">' +
        '<path d="M22 27V14a6 6 0 0 0-12 0v9M10 23l-4.5-4.5M10 23l4.5-4.5" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
      '</svg>'
    );
  }
  return (
    '<svg class="led-svg car" viewBox="0 0 32 32" aria-hidden="true" style="transform:rotate(' + deg + 'deg);">' +
      '<path d="M16 27V6M16 6l-7 7M16 6l7 7" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
    '</svg>'
  );
}

export function initSheetUI({ onStartMove, onSelectionChanged, showToast }) {
  const sheet = document.getElementById("signalSheet");
  const grabber = document.getElementById("sheetGrabber");
  const titleEl = document.getElementById("shTitle");
  const badgesEl = document.getElementById("shBadges");
  const metaEl = document.getElementById("shMeta");
  const favBtn = document.getElementById("shFavBtn");
  const shareBtn = document.getElementById("shShareBtn");
  const refreshBtn = document.getElementById("shRefreshBtn");
  const closeBtn = document.getElementById("shCloseBtn");
  const bodyEl = document.getElementById("shBody");

  const groupModal = document.getElementById("groupModal");
  const groupListEl = document.getElementById("groupList");
  const cancelGroupBtn = document.getElementById("cancelGroup");
  const saveGroupBtn = document.getElementById("saveGroup");

  let seoulPollTimer = null;
  let recState = { step: 0, firstPhase: null, t1: 0, t2: 0 };
  let recTicker = null;
  let manageOpen = false;
  let resetArmed = false;
  let resetArmTimer = null;
  let lastRenderKey = "";

  // Touch swipe down to close
  let touchStartY = 0;
  let touchDeltaY = 0;
  if (grabber) {
    grabber.addEventListener("touchstart", (e) => {
      touchStartY = e.touches[0].clientY;
      touchDeltaY = 0;
      sheet.style.transition = "none";
    }, { passive: true });
    grabber.addEventListener("touchmove", (e) => {
      touchDeltaY = Math.max(0, e.touches[0].clientY - touchStartY);
      sheet.style.transform = "translateY(" + touchDeltaY + "px)";
    }, { passive: true });
    grabber.addEventListener("touchend", () => {
      sheet.style.transition = "";
      sheet.style.transform = "";
      if (touchDeltaY > 70) close();
    });
  }

  function stopRecorder() {
    recState = { step: 0, firstPhase: null, t1: 0, t2: 0 };
    if (recTicker) {
      clearInterval(recTicker);
      recTicker = null;
    }
  }

  function disarmReset() {
    resetArmed = false;
    clearTimeout(resetArmTimer);
  }

  function resolveSelectedMeta(sel) {
    if (!sel) return null;
    if (sel.region === "anyang") {
      const cw = store.allCrosswalks.find(c => String(c.id) === String(sel.id));
      if (!cw) return null;
      const g = getCwGeometry(cw);
      return { region: "anyang", id: cw.id, name: cw.name, lat: g.lat, lng: g.lng, item: cw };
    }
    if (sel.region === "seoul") {
      const ix = store.seoulMap.find(x => String(x.id) === String(sel.id));
      if (!ix) return null;
      return { region: "seoul", id: String(ix.id), name: ix.name || ("서울 교차로 " + ix.id), lat: ix.lat, lng: ix.lng, item: ix };
    }
    if (sel.region === "ulsan") {
      const ix = store.ulsanMap.find(x => String(x.crsrdId) === String(sel.id));
      if (!ix) return null;
      return { region: "ulsan", id: String(ix.crsrdId), name: ix.crsrdNm || ("울산 교차로 " + ix.crsrdId), lat: ix.lat, lng: ix.lng, item: ix };
    }
    return null;
  }

  function open({ region, id, focusDirKey = null }) {
    stopRecorder();
    disarmReset();
    manageOpen = false;
    lastRenderKey = "";

    const meta = resolveSelectedMeta({ region, id });
    if (!meta) return;

    store.selected = {
      region,
      id: String(id),
      name: meta.name,
      lat: meta.lat,
      lng: meta.lng,
      focusDirKey: focusDirKey || null,
      focusSignalKey: null,
    };

    sheet.classList.add("open");
    document.body.classList.add("sheet-open");

    clearInterval(seoulPollTimer);
    seoulPollTimer = null;

    if (region === "seoul") {
      // Reuses shared Firebase/localStorage snapshot with 0 API calls if active;
      // 0s transition auto-refresh in relay.js handles cycle learning automatically.
      fetchSeoulLive(id, { force: false });
    } else if (region === "ulsan" && !Object.keys(store.ulsanLive).length) {
      pollUlsanLive({ force: true });
    }

    render(Date.now(), true);
    if (onSelectionChanged) onSelectionChanged(store.selected);
  }

  function close() {
    clearInterval(seoulPollTimer);
    seoulPollTimer = null;
    stopRecorder();
    disarmReset();
    store.selected = null;
    lastRenderKey = "";
    sheet.classList.remove("open");
    document.body.classList.remove("sheet-open");
    if (onSelectionChanged) onSelectionChanged(null);
  }

  // ===== Render Header =====
  function updateHeader(meta, badgesHtml, subText) {
    titleEl.textContent = meta.name;
    badgesEl.innerHTML = badgesHtml;
    metaEl.textContent = subText;
    const isFav = store.isFavorite(meta.region, meta.id);
    favBtn.classList.toggle("active", isFav);
    favBtn.textContent = isFav ? "★" : "☆";
    favBtn.setAttribute("aria-pressed", String(isFav));
    refreshBtn.hidden = meta.region === "anyang";
  }

  // ===== Render Intersection (Seoul / Ulsan) =====
  function renderIntersectionSheet(meta, now, forceDom) {
    const isSeoul = meta.region === "seoul";
    const extracted = isSeoul
      ? extractSeoulSignals(store.seoulLive[meta.id], store.learnedMem["seoul:" + meta.id], now)
      : extractUlsanSignals(
          store.ulsanLive[meta.id],
          store.ulsanPrevLive[meta.id],
          store.ulsanFetchedAt,
          store.learnedMem["ulsan:" + meta.id],
          now
        );

    const hasPed = extracted.signals.some(s => s.isPed);
    const hasCar = extracted.signals.some(s => !s.isPed);
    const rg = REGIONS[meta.region];

    const trustBadge =
      extracted.source === "live"
        ? '<span class="sh-badge live">실시간 API</span>'
        : extracted.source === "learned"
          ? '<span class="sh-badge learned">학습 예측 · API 0회</span>'
          : '<span class="sh-badge muted">조회 중</span>';

    const typeBadge =
      hasPed && hasCar
        ? '<span class="sh-badge neutral">보행·차량</span>'
        : hasPed
          ? '<span class="sh-badge ped">보행</span>'
          : '<span class="sh-badge car">차량</span>';

    const subText =
      rg.fullName +
      (extracted.source === "live" && extracted.updatedAt
        ? " · " + fmtCalTime(extracted.updatedAt, now) + " 기준"
        : extracted.source === "learned" && extracted.updatedAt
          ? " · " + fmtCalTime(extracted.updatedAt, now) + " 보정본"
          : " · " + rg.sourceLabel);

    updateHeader(meta, typeBadge + trustBadge, subText);

    // Pick focused signal
    let focused = null;
    if (extracted.signals.length) {
      if (store.selected.focusSignalKey) {
        focused = extracted.signals.find(s => s.key === store.selected.focusSignalKey) || null;
      }
      if (!focused && store.selected.focusDirKey) {
        focused =
          extracted.signals.find(s => s.dirKey === store.selected.focusDirKey && (store.signalMode === "ped" ? s.isPed : !s.isPed)) ||
          extracted.signals.find(s => s.dirKey === store.selected.focusDirKey) ||
          null;
      }
      if (!focused) {
        const modeMatches = extracted.signals.filter(s => (store.signalMode === "ped" ? s.isPed : !s.isPed));
        const pool = modeMatches.length ? modeMatches : extracted.signals;
        focused = pool.find(s => s.phase === "green") || pool.find(s => s.phase === "yellow") || pool[0];
      }
      if (focused) {
        store.selected.focusSignalKey = focused.key;
        store.selected.focusDirKey = focused.dirKey;
      }
    }

    // Evaluate green-light alert if active for this intersection
    if (store.alertTarget && store.alertTarget.region === meta.region && store.alertTarget.id === meta.id) {
      const targetSig = extracted.signals.find(s => s.key === store.alertTarget.dirKey) || focused;
      if (targetSig) evaluateSignalAlert(targetSig.phase, targetSig.sec, showToast);
    }

    const domKey = [
      meta.region,
      meta.id,
      extracted.source,
      focused ? focused.key + ":" + focused.phase + ":" + focused.sec : "none",
      extracted.signals.map(s => s.key + s.phase + (s.sec ?? "")).join(","),
      store.alertTarget ? store.alertTarget.id + store.alertTarget.dirKey : "",
      store.gps.active ? Math.round(store.gps.lat * 10000) + ":" + Math.round(store.gps.lng * 10000) : "nogps",
      store.seoulQuota.count,
    ].join("|");

    if (!forceDom && domKey === lastRenderKey) return;
    lastRenderKey = domKey;

    if (!extracted.hasData) {
      const manualKey = meta.region + "_" + meta.id;
      const manualSt = getManualStateForCw({ id: manualKey }, now);
      if (manualSt.anchor || store.selected.manualOverride) {
        // Render full community manual LED + quick sync + 3-step stopwatch right inside this sheet!
        renderAnyangSheet(
          {
            region: meta.region,
            id: manualKey,
            name: meta.name,
            lat: meta.lat,
            lng: meta.lng,
            item: {
              id: manualKey,
              name: meta.name,
              dong: rg.fullName + " (직접 보정)",
              isIntersection: true,
              signalType: store.signalMode,
              custom: true,
              isFallback: true,
            },
          },
          now,
          forceDom
        );
        return;
      }

      const noLiveItem = isSeoul && store.seoulLive[meta.id] && store.seoulLive[meta.id].item === null;
      bodyEl.innerHTML =
        '<div class="sh-empty">' +
          (noLiveItem
            ? '<div>이 교차로는 공공 실시간 API가 제공되지 않아요.<br>직접 신호를 측정해 모든 기기와 공유할 수 있어요.</div>' +
              '<button type="button" class="btn primary" id="shManualFallbackBtn" style="margin-top:6px;max-width:240px;">⚙ 직접 측정해서 공유하기</button>'
            : '<div class="sh-spinner"></div><div>실시간 신호 정보를 불러오는 중…</div>') +
        '</div>';
      bodyEl.querySelector("#shManualFallbackBtn")?.addEventListener("click", () => {
        store.selected.manualOverride = true;
        manageOpen = true;
        render(Date.now(), true);
      });
      return;
    }

    // 1) Focused LED Hero Card
    let heroHtml = "";
    if (focused) {
      const pc = PHASE_COLORS[focused.phase] || PHASE_COLORS.unset;
      const soon = focused.sec != null && focused.sec <= 5;
      const alertOn = isAlertActiveFor(meta.region, meta.id, focused.key);
      const totalCycle = focused.greenSec && focused.redSec ? focused.greenSec + focused.redSec : null;
      const curPhaseLen =
        focused.phase === "green"
          ? focused.greenSec
          : focused.phase === "red"
            ? focused.redSec
            : 4;
      const pct =
        focused.sec != null && curPhaseLen
          ? Math.max(0, Math.min(100, (focused.sec / curPhaseLen) * 100))
          : 100;

      let walkHtml = "";
      if (focused.isPed && store.gps.active && store.gps.lat != null) {
        const d = distMeters(store.gps.lat, store.gps.lng, meta.lat, meta.lng);
        const advice = computeWalkAdvice(d, focused.phase, focused.sec);
        if (advice) {
          walkHtml =
            '<div class="walk-advice ' + advice.tone + '">' +
              '<span class="wa-label">' + escapeHtml(advice.label) + '</span>' +
              '<span class="wa-detail">' + escapeHtml(advice.detail) + '</span>' +
            '</div>';
        }
      }

      const iconSvg = focused.isPed
        ? (focused.phase === "green" ? PED_SVG_GREEN : PED_SVG_RED)
        : bigCarSvg(focused.kind, focused.dirKey);

      const phaseText = focused.isPed ? pc.labelPed : pc.labelCar;
      const cycleNote = totalCycle
        ? "초록 " + focused.greenSec + "초 · 빨강 " + focused.redSec + "초"
        : (focused.source === "live" ? "실시간 수신 중" : "학습 예측");

      heroHtml =
        '<div class="led-hero ' + focused.phase + (soon ? " soon" : "") + '">' +
          '<div class="led-hero-top">' +
            '<span class="led-dir-chip">' + escapeHtml(focused.dir.label + "쪽 · " + focused.label) + '</span>' +
            '<button type="button" class="alert-toggle-btn' + (alertOn ? " active" : "") + '" id="shAlertBtn">' +
              (alertOn ? "🔔 알림 켜짐" : "🔔 초록불 알림") +
            '</button>' +
          '</div>' +
          '<div class="led-main-row">' +
            '<div class="led-lamp-box">' + iconSvg + '</div>' +
            '<div class="led-readout">' +
              '<div class="led-phase-label">' + escapeHtml(phaseText) + '</div>' +
              '<div class="led-digits">' + (focused.sec != null ? fmtSec(focused.sec) : "미제공") + '</div>' +
              '<div class="led-sub">' + escapeHtml(cycleNote) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="led-bar"><div class="led-bar-fill" style="width:' + pct + '%;"></div></div>' +
          walkHtml +
        '</div>';
    }

    // 2) 3x3 Intersection Compass Diagram
    const byDir = new Map();
    for (const s of extracted.signals) {
      if (!byDir.has(s.dirKey)) byDir.set(s.dirKey, []);
      byDir.get(s.dirKey).push(s);
    }

    const cells = Array.from({ length: 9 }, () => null);
    for (const d of DIRS) {
      const list = byDir.get(d.k);
      if (list && list.length) {
        cells[d.row * 3 + d.col] = { dir: d, list };
      }
    }

    const gridHtml =
      '<div class="compass-section">' +
        '<div class="section-label-row">' +
          '<span>교차로 방향별 신호 (탭하여 크게 보기)</span>' +
          '<span class="compass-north">N ↑</span>' +
        '</div>' +
        '<div class="compass-grid">' +
          cells.map((cell, idx) => {
            if (idx === 4) {
              return (
                '<div class="compass-center">' +
                  '<div class="cc-cross"></div>' +
                  '<span class="cc-text">교차로</span>' +
                '</div>'
              );
            }
            if (!cell) return '<div class="compass-cell empty"></div>';
            return (
              '<div class="compass-cell">' +
                '<div class="cc-dir-label">' + escapeHtml(cell.dir.short) + '</div>' +
                '<div class="cc-chips">' +
                  cell.list.map(s => {
                    const isFocused = focused && focused.key === s.key;
                    const col = PHASE_COLORS[s.phase]?.main || "#94a3b8";
                    const kindTag =
                      s.kind === "ped" ? "보행" :
                      s.kind === "st" ? arrowSvg("straight", getCarDriveDeg(s.dirKey), col) :
                      s.kind === "lt" ? arrowSvg("left", getCarDriveDeg(s.dirKey), col) :
                      s.kind === "ut" ? arrowSvg("uturn", getCarDriveDeg(s.dirKey), col) :
                      "버스";
                    return (
                      '<button type="button" class="cc-sig-btn ' + s.phase + (isFocused ? " focused" : "") + '" data-sigkey="' + s.key + '">' +
                        '<span class="cc-kind">' + kindTag + '</span>' +
                        '<span class="cc-sec">' + (s.sec != null ? s.sec + "s" : "·") + '</span>' +
                      '</button>'
                    );
                  }).join("") +
                '</div>' +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</div>';

    // 3) Footer bar (quota + refresh info)
    const footerHtml =
      '<div class="sh-footer-note">' +
        (isSeoul
          ? '<span>오늘 서울 조회 ' + store.seoulQuota.count + '/' + SEOUL_DAILY_QUOTA + ' · 4시간 학습 재사용</span>'
          : '<span>울산 20초 자동 갱신 · 황색/더미 자동 보정</span>') +
      '</div>';

    bodyEl.innerHTML = heroHtml + gridHtml + footerHtml;

    // Bind events
    const alertBtn = bodyEl.querySelector("#shAlertBtn");
    if (alertBtn && focused) {
      alertBtn.addEventListener("click", () => {
        toggleSignalAlert(
          {
            region: meta.region,
            id: meta.id,
            dirKey: focused.key,
            name: meta.name + " " + focused.dir.short + " " + focused.label,
            currentPhase: focused.phase,
          },
          showToast
        );
        render(Date.now(), true);
      });
    }

    bodyEl.querySelectorAll("[data-sigkey]").forEach(btn => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.sigkey;
        const sig = extracted.signals.find(s => s.key === key);
        if (!sig) return;
        store.selected.focusSignalKey = sig.key;
        store.selected.focusDirKey = sig.dirKey;
        render(Date.now(), true);
      });
    });
  }

  // ===== Render Anyang / Community Crosswalk =====
  function renderAnyangSheet(meta, now, forceDom) {
    const cw = meta.item;
    const st = getManualStateForCw(cw, now);
    const isSet = !!st.anchor;
    const hasTimer = !!(st.anchor && st.hasCycle && st.remaining != null);
    const phase = isSet ? st.phase : "unset";
    const soon = hasTimer && st.remaining <= 5;
    const members = getGroupMembers(cw.id);
    const todRecs = loadTodForId(cw.id);
    const curSlot = getTodSlot(now);

    const trustBadge = hasTimer
      ? (st.slotMatch
          ? '<span class="sh-badge live">' + (st.cfg.measured ? "사용자 실측" : "보정됨") + '</span>'
          : '<span class="sh-badge warn">시간대 경과</span>')
      : isSet
        ? '<span class="sh-badge warn">색만 기록</span>'
        : '<span class="sh-badge muted">미측정</span>';

    const kindLabel = cw.signalSource === "osm" ? "신호등" : (cw.isIntersection !== false ? "교차로" : "단일로");
    const kindBadge = '<span class="sh-badge ped">보행 · ' + kindLabel + '</span>';
    const subText = (cw.dong || "안양 평촌") + (cw.length ? " · 길이 " + cw.length : "") + (members.length > 1 ? " · " + members.length + "곳 묶임" : "");
    updateHeader(meta, kindBadge + trustBadge, subText);

    // Evaluate green-light alert
    if (store.alertTarget && store.alertTarget.region === "anyang" && store.alertTarget.id === String(cw.id)) {
      evaluateSignalAlert(phase, st.remaining, showToast);
    }

    const domKey = [
      "anyang",
      cw.id,
      phase,
      hasTimer ? fmtMMSS(st.remaining) : "",
      st.cfg.red ?? "",
      st.cfg.green ?? "",
      st.anchor?.ts ?? "",
      manageOpen ? 1 : 0,
      recState.step,
      resetArmed ? 1 : 0,
      members.length,
      store.alertTarget ? store.alertTarget.id : "",
      store.gps.active ? Math.round(store.gps.lat * 10000) + ":" + Math.round(store.gps.lng * 10000) : "nogps",
    ].join("|");

    if (!forceDom && domKey === lastRenderKey) return;
    lastRenderKey = domKey;

    const alertOn = isAlertActiveFor("anyang", cw.id, "");
    const pct = hasTimer ? Math.max(0, Math.min(100, (st.remaining / st.duration) * 100)) : (isSet ? 100 : 0);

    let subNote = "아래 버튼으로 지금 신호 색을 바로 맞출 수 있어요";
    if (hasTimer) {
      const calStr = fmtCalTime(st.anchor.ts, now);
      subNote = st.slotMatch
        ? calStr + " 맞춤 · 빨강 " + st.cfg.red + "초 / 초록 " + st.cfg.green + "초"
        : calStr + " 맞춤(" + (TOD_LABELS[st.anchorSlot] || "") + ") · 현재 시간대와 달라 재보정 권장";
    } else if (isSet) {
      subNote = "주기 미설정 · 아래 [주기 측정·관리]에서 초를 재 주세요";
    }

    let walkHtml = "";
    if (hasTimer && store.gps.active && store.gps.lat != null) {
      const d = distMeters(store.gps.lat, store.gps.lng, meta.lat, meta.lng);
      const advice = computeWalkAdvice(d, phase, st.remaining);
      if (advice) {
        walkHtml =
          '<div class="walk-advice ' + advice.tone + '">' +
            '<span class="wa-label">' + escapeHtml(advice.label) + '</span>' +
            '<span class="wa-detail">' + escapeHtml(advice.detail) + '</span>' +
          '</div>';
      }
    }

    const heroHtml =
      '<div class="led-hero ' + phase + (soon ? " soon" : "") + '">' +
        '<div class="led-hero-top">' +
          '<span class="led-dir-chip">보행자 횡단보도</span>' +
          (hasTimer
            ? '<button type="button" class="alert-toggle-btn' + (alertOn ? " active" : "") + '" id="shAlertBtn">' +
                (alertOn ? "🔔 알림 켜짐" : "🔔 초록불 알림") +
              '</button>'
            : '') +
        '</div>' +
        '<div class="led-main-row">' +
          '<div class="led-lamp-box">' + (phase === "green" ? PED_SVG_GREEN : PED_SVG_RED) + '</div>' +
          '<div class="led-readout">' +
            '<div class="led-phase-label">' + (phase === "green" ? "지금 초록불" : phase === "red" ? "지금 빨강불" : "아직 측정 전") + '</div>' +
            '<div class="led-digits">' + (hasTimer ? fmtMMSS(st.remaining) : "--:--") + '</div>' +
            '<div class="led-sub' + (hasTimer && !st.slotMatch ? " warn" : "") + '">' + escapeHtml(subNote) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="led-bar"><div class="led-bar-fill" style="width:' + pct + '%;"></div></div>' +
        walkHtml +
      '</div>';

    // Quick One-Tap Sync directly in bottom sheet!
    const quickSyncHtml =
      '<div class="quick-sync-row">' +
        '<button type="button" class="qsync-btn green" id="shSyncGreen"><span class="qdot g"></span>지금 초록</button>' +
        '<button type="button" class="qsync-btn red" id="shSyncRed"><span class="qdot r"></span>지금 빨강</button>' +
        '<button type="button" class="qsync-btn manage' + (manageOpen ? " open" : "") + '" id="shToggleManage">' +
          (manageOpen ? "접기 ▴" : "측정·관리 ▾") +
        '</button>' +
      '</div>';

    let manageHtml = "";
    if (manageOpen) {
      const todHtml = ["morning", "day", "evening", "night"].map(slot => {
        const rec = todRecs[slot];
        const ok = rec && rec.red >= 10 && rec.green >= 5;
        return (
          '<div class="tod-pill' + (slot === curSlot ? " current" : "") + (ok ? " saved" : "") + '">' +
            '<span class="tp-name">' + TOD_LABELS[slot] + '</span>' +
            '<span class="tp-val">' + (ok ? rec.red + "/" + rec.green + "s" : "—") + '</span>' +
          '</div>'
        );
      }).join("");

      const recTimeStr =
        recState.step === 1
          ? ((now - recState.t1) / 1000).toFixed(1) + "s"
          : recState.step === 2
            ? ((now - recState.t2) / 1000).toFixed(1) + "s"
            : "0.0s";

      let recStepText = "지금 보이는 신호 색을 눌러 측정을 시작하세요";
      let recNextLabel = "다음 색 바뀜";
      let recNextCls = "green";
      if (recState.step === 1) {
        recStepText = recState.firstPhase === "red" ? "초록불로 바뀌는 순간 눌러 주세요" : "빨강불로 바뀌는 순간 눌러 주세요";
        recNextLabel = recState.firstPhase === "red" ? "초록불로 바뀜" : "빨강불로 바뀜";
        recNextCls = recState.firstPhase === "red" ? "green" : "red";
      } else if (recState.step === 2) {
        const firstSec = Math.max(1, Math.round((recState.t2 - recState.t1) / 1000));
        recStepText =
          (recState.firstPhase === "red" ? "빨강 " : "초록 ") +
          firstSec +
          "초 기록됨 · 다시 " +
          (recState.firstPhase === "red" ? "빨강불이면 완료!" : "초록불이면 완료!");
        recNextLabel = recState.firstPhase === "red" ? "다시 빨강불 · 저장" : "다시 초록불 · 저장";
        recNextCls = recState.firstPhase === "red" ? "red" : "green";
      }

      manageHtml =
        '<div class="manage-panel">' +
          '<div class="mp-block">' +
            '<div class="mp-title"><span>3스텝 신호 주기 측정 (스톱워치)</span><span class="mp-sub">모든 기기 자동 공유</span></div>' +
            '<div class="rec-steps">' +
              '<span class="' + (recState.step === 0 ? "on" : "done") + '">① 시작</span>' +
              '<span class="' + (recState.step === 1 ? "on" : recState.step > 1 ? "done" : "") + '">② 전환</span>' +
              '<span class="' + (recState.step === 2 ? "on" : "") + '">③ 저장</span>' +
            '</div>' +
            '<div class="rec-display">' +
              '<div class="rec-hint">' + escapeHtml(recStepText) + '</div>' +
              '<div class="rec-timer" id="recTimerVal">' + recTimeStr + '</div>' +
            '</div>' +
            (recState.step === 0
              ? '<div class="mp-row">' +
                  '<button type="button" class="qsync-btn red" id="recStartRed"><span class="qdot r"></span>빨강 시작</button>' +
                  '<button type="button" class="qsync-btn green" id="recStartGreen"><span class="qdot g"></span>초록 시작</button>' +
                '</div>'
              : '<div class="mp-row">' +
                  '<button type="button" class="qsync-btn ' + recNextCls + '" id="recNextBtn">' + escapeHtml(recNextLabel) + '</button>' +
                  '<button type="button" class="mp-btn-sm" id="recCancelBtn">취소</button>' +
                '</div>') +
          '</div>' +

          '<div class="mp-block">' +
            '<div class="mp-title"><span>직접 초 입력</span><span>시간대별 기록</span></div>' +
            '<div class="dur-grid">' +
              '<div class="dur-box">' +
                '<label for="shRedInput">빨강 (초)</label>' +
                '<div class="stepper">' +
                  '<button type="button" data-step="red" data-delta="-5">-5</button>' +
                  '<input id="shRedInput" type="number" min="10" max="300" value="' + (st.cfg.red || "") + '" placeholder="예: 90">' +
                  '<button type="button" data-step="red" data-delta="5">+5</button>' +
                '</div>' +
              '</div>' +
              '<div class="dur-box">' +
                '<label for="shGreenInput">초록 (초)</label>' +
                '<div class="stepper">' +
                  '<button type="button" data-step="green" data-delta="-5">-5</button>' +
                  '<input id="shGreenInput" type="number" min="5" max="180" value="' + (st.cfg.green || "") + '" placeholder="예: 30">' +
                  '<button type="button" data-step="green" data-delta="5">+5</button>' +
                '</div>' +
              '</div>' +
            '</div>' +
            '<div class="tod-grid">' + todHtml + '</div>' +
          '</div>' +

          '<div class="mp-actions">' +
            '<button type="button" class="mp-action-btn group" id="shGroupBtn">🔗 같은 신호 묶기' + (members.length > 1 ? ' (' + members.length + '곳)' : '') + '</button>' +
            '<div class="mp-row">' +
              '<button type="button" class="mp-action-btn" id="shMoveBtn">위치 이동</button>' +
              '<button type="button" class="mp-action-btn' + (resetArmed ? " armed" : "") + '" id="shResetBtn"' + (!isSet && !st.hasCycle ? ' disabled' : '') + '>' + (resetArmed ? "한 번 더 누르기" : "초기화") + '</button>' +
              '<button type="button" class="mp-action-btn danger" id="shHideBtn">숨기기</button>' +
            '</div>' +
          '</div>' +
        '</div>';
    }

    bodyEl.innerHTML = heroHtml + quickSyncHtml + manageHtml;
    bindAnyangEvents(cw, st, phase);
  }

  function bindAnyangEvents(cw, st, phase) {
    const alertBtn = bodyEl.querySelector("#shAlertBtn");
    if (alertBtn) {
      alertBtn.addEventListener("click", () => {
        toggleSignalAlert({ region: "anyang", id: cw.id, dirKey: "", name: cw.name, currentPhase: phase }, showToast);
        render(Date.now(), true);
      });
    }

    bodyEl.querySelector("#shSyncGreen")?.addEventListener("click", () => {
      saveAnchor(cw.id, "green");
      if (!st.hasCycle) {
        manageOpen = true;
        showToast("초록 기록 완료! 아래에서 신호 주기도 재어 보세요");
      } else {
        showToast("지금 초록불로 모든 기기에 동기화했어요");
      }
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shSyncRed")?.addEventListener("click", () => {
      saveAnchor(cw.id, "red");
      if (!st.hasCycle) {
        manageOpen = true;
        showToast("빨강 기록 완료! 아래에서 신호 주기도 재어 보세요");
      } else {
        showToast("지금 빨강불로 모든 기기에 동기화했어요");
      }
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shToggleManage")?.addEventListener("click", () => {
      manageOpen = !manageOpen;
      if (!manageOpen) stopRecorder();
      render(Date.now(), true);
    });

    if (!manageOpen) return;

    const beginRec = (firstPhase) => {
      if (navigator.vibrate) try { navigator.vibrate(25); } catch {}
      recState = { step: 1, firstPhase, t1: Date.now(), t2: 0 };
      clearInterval(recTicker);
      recTicker = setInterval(() => {
        const el = document.getElementById("recTimerVal");
        if (!el || recState.step === 0) return;
        const baseT = recState.step === 1 ? recState.t1 : recState.t2;
        el.textContent = ((Date.now() - baseT) / 1000).toFixed(1) + "s";
      }, 100);
      render(Date.now(), true);
    };

    bodyEl.querySelector("#recStartRed")?.addEventListener("click", () => beginRec("red"));
    bodyEl.querySelector("#recStartGreen")?.addEventListener("click", () => beginRec("green"));
    bodyEl.querySelector("#recCancelBtn")?.addEventListener("click", () => {
      stopRecorder();
      render(Date.now(), true);
    });

    bodyEl.querySelector("#recNextBtn")?.addEventListener("click", () => {
      const now = Date.now();
      if (navigator.vibrate) try { navigator.vibrate(35); } catch {}
      if (recState.step === 1) {
        recState.t2 = now;
        recState.step = 2;
        render(now, true);
      } else if (recState.step === 2) {
        const d1 = Math.round((recState.t2 - recState.t1) / 1000);
        const d2 = Math.round((now - recState.t2) / 1000);
        const r = Math.max(10, Math.min(300, recState.firstPhase === "red" ? d1 : d2));
        const g = Math.max(5, Math.min(180, recState.firstPhase === "green" ? d1 : d2));
        saveCfg(cw.id, r, g, true);
        saveAnchor(cw.id, recState.firstPhase);
        stopRecorder();
        showToast("주기 저장 완료! 빨강 " + r + "초 / 초록 " + g + "초");
        render(Date.now(), true);
      }
    });

    const redEl = bodyEl.querySelector("#shRedInput");
    const greenEl = bodyEl.querySelector("#shGreenInput");
    const applyManual = () => {
      if (!redEl || !greenEl) return;
      if (redEl.value === "" || greenEl.value === "") return;
      const r = Math.max(10, Math.min(300, Number(redEl.value)));
      const g = Math.max(5, Math.min(180, Number(greenEl.value)));
      if (Number.isNaN(r) || Number.isNaN(g)) return;
      saveCfg(cw.id, r, g, true);
      showToast("주기 저장됨 (" + r + "초 / " + g + "초)");
      render(Date.now(), true);
    };
    redEl?.addEventListener("change", applyManual);
    greenEl?.addEventListener("change", applyManual);
    bodyEl.querySelectorAll("[data-step]").forEach(btn => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.step === "red" ? redEl : greenEl;
        if (!target) return;
        const cur = Number(target.value) || (btn.dataset.step === "red" ? 80 : 25);
        target.value = String(cur + Number(btn.dataset.delta));
        applyManual();
      });
    });

    bodyEl.querySelector("#shGroupBtn")?.addEventListener("click", () => openGroupModal(cw));
    bodyEl.querySelector("#shMoveBtn")?.addEventListener("click", () => {
      if (onStartMove) onStartMove(cw.id);
    });
    bodyEl.querySelector("#shResetBtn")?.addEventListener("click", () => {
      if (!resetArmed) {
        resetArmed = true;
        clearTimeout(resetArmTimer);
        resetArmTimer = setTimeout(() => {
          resetArmed = false;
          render(Date.now(), true);
        }, 3200);
        render(Date.now(), true);
        return;
      }
      disarmReset();
      const cnt = resetSignal(cw.id);
      showToast(cnt > 1 ? "묶인 " + cnt + "곳을 함께 초기화했어요" : "측정 전 상태로 초기화했어요");
      render(Date.now(), true);
    });
    bodyEl.querySelector("#shHideBtn")?.addEventListener("click", () => {
      const h = loadHiddenSet();
      h.add(cw.id);
      saveHiddenSet(h);
      close();
      showToast("지도에서 숨겼어요 (하단 복원 버튼으로 되돌리기)");
    });
  }

  // ===== Group Modal (Anyang) =====
  function openGroupModal(curCw) {
    const curPos = getCwGeometry(curCw);
    const curMembers = new Set(getGroupMembers(curCw.id));
    const nearby = store.allCrosswalks
      .filter(c => c.id !== curCw.id && c.lat && c.lon && (c.hasSignal !== false || c.custom))
      .map(c => {
        const p = getCwGeometry(c);
        return { cw: c, d: distMeters(curPos.lat, curPos.lng, p.lat, p.lng) };
      })
      .filter(x => x.d <= 220)
      .sort((a, b) => a.d - b.d)
      .slice(0, 12);

    if (!nearby.length) {
      groupListEl.innerHTML = '<div class="search-empty-hint">근처 220m 안에 다른 신호등이 없어요.</div>';
    } else {
      groupListEl.innerHTML = nearby.map(x =>
        '<label class="group-option">' +
          '<input type="checkbox" value="' + escapeHtml(x.cw.id) + '"' + (curMembers.has(x.cw.id) ? " checked" : "") + '>' +
          '<span class="go-name">' + escapeHtml(x.cw.name) + '</span>' +
          '<span class="go-dist">' + Math.round(x.d) + 'm</span>' +
        '</label>'
      ).join("");
    }
    groupModal.classList.add("open");
  }

  cancelGroupBtn?.addEventListener("click", () => groupModal.classList.remove("open"));
  groupModal?.addEventListener("click", (e) => { if (e.target === groupModal) groupModal.classList.remove("open"); });
  saveGroupBtn?.addEventListener("click", () => {
    if (!store.selected || store.selected.region !== "anyang") return;
    const selId = store.selected.id;
    const checkedIds = Array.from(groupListEl.querySelectorAll("input[type=checkbox]:checked")).map(el => el.value);
    const gmap = loadGroups();
    const toMove = new Set([selId, ...checkedIds]);
    for (const gk of Object.keys(gmap)) {
      const next = (Array.isArray(gmap[gk]) ? gmap[gk] : []).filter(id => !toMove.has(id));
      if (next.length >= 2) gmap[gk] = next;
      else delete gmap[gk];
    }
    if (checkedIds.length >= 1) {
      const members = [selId, ...checkedIds];
      gmap["grp_" + Date.now()] = members;
      const curCfg = loadCfg(selId);
      const curAnchor = loadAnchor(selId);
      saveGroupsMap(gmap);
      if (curCfg && curCfg.red >= 10 && curCfg.green >= 5) saveCfg(selId, curCfg.red, curCfg.green, curCfg.measured);
      if (curAnchor) copyAnchorToMembers(curAnchor, members);
      showToast("🔗 " + members.length + "곳을 같은 신호 그룹으로 묶었어요");
    } else {
      saveGroupsMap(gmap);
      showToast("신호 그룹 연동을 해제했어요");
    }
    groupModal.classList.remove("open");
    render(Date.now(), true);
  });

  // ===== Header Button Handlers =====
  favBtn.addEventListener("click", () => {
    if (!store.selected) return;
    const added = store.toggleFavorite(store.selected);
    showToast(added ? "★ 즐겨찾기에 추가했어요" : "즐겨찾기에서 해제했어요");
    render(Date.now(), true);
  });

  shareBtn.addEventListener("click", async () => {
    const url = buildShareUrl(store.selected);
    const title = store.selected ? store.selected.name + " — 실시간 신호등" : "실시간 신호등";
    if (navigator.share) {
      try {
        await navigator.share({ title, url });
        return;
      } catch {}
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast("현재 신호등 링크를 복사했어요");
    } catch {
      showToast("링크: " + url);
    }
  });

  refreshBtn.addEventListener("click", () => {
    if (!store.selected) return;
    if (store.selected.region === "seoul") {
      showToast("서울 실시간 신호 새로 보정 중…");
      fetchSeoulLive(store.selected.id, { force: true });
    } else if (store.selected.region === "ulsan") {
      showToast("울산 실시간 신호 새로 불러오는 중…");
      pollUlsanLive({ force: true });
    }
  });

  closeBtn.addEventListener("click", close);

  function render(now = Date.now(), forceDom = false) {
    if (!store.selected) return;
    const meta = resolveSelectedMeta(store.selected);
    if (!meta) {
      close();
      return;
    }
    if (meta.region === "anyang") renderAnyangSheet(meta, now, forceDom);
    else renderIntersectionSheet(meta, now, forceDom);
  }

  store.on("seoul:updated", () => render(Date.now(), true));
  store.on("ulsan:updated", () => render(Date.now(), true));
  store.on("anyang:changed", () => render(Date.now(), true));
  store.on("gps:changed", () => render(Date.now(), false));
  store.on("alert:changed", () => render(Date.now(), true));

  return { open, close, tick: (now) => render(now, false) };
}
