import {
  DIRS,
  PHASE_COLORS,
  REGIONS,
  TOD_LABELS,
} from "../config.js";
import {
  copyAnchorToMembers,
  deleteMyCustomCrosswalk,
  getCwGeometry,
  getGroupMembers,
  getManualStateForCw,
  getMissingReportCount,
  getSignalFeedback,
  isMyCustomCrosswalk,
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
  submitMissingReport,
  submitSignalFeedback,
  syncAndAutoCalibrateAnchor,
  syncGroupFromLeader,
} from "../api/firebase.js";
import { fetchSeoulLive, getSeoulError, pollUlsanLive } from "../api/relay.js";
import { buildShareUrl } from "../map/kakao-map.js";
import { arrowSvg } from "../map/renderer.js";
import {
  computeWalkAdvice,
  distMeters,
  extractSeoulSignals,
  extractUlsanSignals,
  fmtAgeSec,
  fmtCalTime,
  fmtMMSS,
  fmtSec,
  getCarDriveDeg,
  getTodSlot,
} from "../signal-engine.js";
import { store } from "../state.js";
import {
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

function friendlyPhaseHeadline(phase, isPed, sec) {
  if (sec === 0 && phase !== "unset") {
    return "곧 신호가 바뀌어요";
  }
  if (phase === "green") {
    if (sec != null && sec <= 5) return isPed ? "곧 빨강불! 조심하세요" : "곧 멈춰요! 조심하세요";
    return isPed ? "지금 건너세요!" : "지금 출발해요!";
  }
  if (phase === "yellow") {
    return "곧 바뀌어요! (노란불)";
  }
  if (phase === "red") {
    if (sec != null && sec >= 90) return isPed ? "대기 시간이 길어요" : "정지 대기가 길어요";
    if (sec != null && sec >= 30) return isPed ? "신호를 기다려요" : "정지 신호예요";
    return isPed ? "잠깐 기다려요" : "잠깐 멈춰요";
  }
  return "아직 시간이 없어요";
}

function friendlyCountdownSub(phase, sec) {
  if (sec == null) return "";
  const s = Math.max(0, Math.ceil(sec));
  if (s === 0) return "잠시 후 다음 신호로 전환돼요";
  if (phase === "green") return "빨강불까지 " + s + "초 남았어요";
  if (phase === "yellow") return "잠시 후 빨강불로 바뀌어요";
  if (phase === "red") return "초록불까지 " + s + "초 남았어요";
  return "";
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
  const collapseBtn = document.getElementById("shCollapseBtn");
  const closeBtn = document.getElementById("shCloseBtn");
  const bodyEl = document.getElementById("shBody");

  // Inject compact mini-pill element inside header left for minimized state
  let miniPillEl = document.getElementById("shMiniPill");
  if (!miniPillEl && titleEl && titleEl.parentElement) {
    miniPillEl = document.createElement("div");
    miniPillEl.id = "shMiniPill";
    miniPillEl.className = "sh-mini-pill unset";
    titleEl.parentElement.insertBefore(miniPillEl, badgesEl);
  }

  const groupModal = document.getElementById("groupModal");
  const groupListEl = document.getElementById("groupList");
  const cancelGroupBtn = document.getElementById("cancelGroup");
  const saveGroupBtn = document.getElementById("saveGroup");

  let viewMode = "main"; // "main" | "measure" | "fix"
  let minimized = false;
  let presetOpen = false;
  let presetRed = 90;
  let presetGreen = 30;
  let recState = { step: 0, firstPhase: null, t1: 0, t2: 0 };
  let recTicker = null;
  let resetArmed = false;
  let resetArmTimer = null;
  let lastRenderKey = "";

  function setMinimized(next) {
    minimized = !!next;
    sheet.classList.toggle("minimized", minimized);
    document.body.classList.toggle("sheet-minimized", minimized);
    if (collapseBtn) {
      collapseBtn.textContent = minimized ? "▴" : "▾";
      collapseBtn.setAttribute("aria-label", minimized ? "상세 카드 펼치기" : "상세 카드 접기");
    }
  }

  collapseBtn?.addEventListener("click", () => setMinimized(!minimized));

  // Touch swipe down to minimize (first) or close (when already minimized); tap grabber to toggle
  let touchStartY = 0;
  let touchDeltaY = 0;
  if (grabber) {
    grabber.addEventListener("click", () => setMinimized(!minimized));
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
      if (touchDeltaY > 65) {
        if (!minimized) setMinimized(true);
        else close();
      }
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
      return { region: "anyang", id: cw.id, manualId: cw.id, name: cw.name, lat: g.lat, lng: g.lng, item: cw, isApiRegion: false };
    }
    if (sel.region === "seoul") {
      const ix = store.seoulMap.find(x => String(x.id) === String(sel.id));
      if (!ix) return null;
      return {
        region: "seoul",
        id: String(ix.id),
        manualId: "seoul_" + ix.id,
        name: ix.name || ("서울 신호등 " + ix.id),
        lat: ix.lat,
        lng: ix.lng,
        item: ix,
        isApiRegion: true,
      };
    }
    if (sel.region === "ulsan") {
      const ix = store.ulsanMap.find(x => String(x.crsrdId) === String(sel.id));
      if (!ix) return null;
      return {
        region: "ulsan",
        id: String(ix.crsrdId),
        manualId: "ulsan_" + ix.crsrdId,
        name: ix.crsrdNm || ("울산 신호등 " + ix.crsrdId),
        lat: ix.lat,
        lng: ix.lng,
        item: ix,
        isApiRegion: true,
      };
    }
    return null;
  }

  function open({ region, id, focusDirKey = null, startMeasure = false }) {
    stopRecorder();
    disarmReset();
    setMinimized(false);
    viewMode = startMeasure ? "measure" : "main";
    presetOpen = false;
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
      manualOverride: false,
    };

    sheet.classList.add("open");
    document.body.classList.add("sheet-open");

    if (region === "seoul") {
      fetchSeoulLive(id, { force: false });
    } else if (region === "ulsan" && !Object.keys(store.ulsanLive).length) {
      pollUlsanLive({ force: true });
    }

    render(Date.now(), true);
    if (onSelectionChanged) onSelectionChanged(store.selected);
  }

  function close() {
    stopRecorder();
    disarmReset();
    setMinimized(false);
    viewMode = "main";
    presetOpen = false;
    store.selected = null;
    lastRenderKey = "";
    sheet.classList.remove("open");
    document.body.classList.remove("sheet-open");
    if (onSelectionChanged) onSelectionChanged(null);
  }

  function updateHeader(meta, badgesHtml, subText, miniSummary = null) {
    titleEl.textContent = meta.name;
    badgesEl.innerHTML = badgesHtml;
    metaEl.textContent = subText;
    if (miniPillEl) {
      if (miniSummary) {
        miniPillEl.className = "sh-mini-pill " + (miniSummary.phase || "unset");
        miniPillEl.textContent = miniSummary.text;
      } else {
        miniPillEl.className = "sh-mini-pill unset";
        miniPillEl.textContent = subText;
      }
    }
    const isFav = store.isFavorite(meta.region, meta.id);
    favBtn.classList.toggle("active", isFav);
    favBtn.textContent = isFav ? "★" : "☆";
    favBtn.setAttribute("aria-pressed", String(isFav));
    refreshBtn.hidden = !meta.isApiRegion || viewMode !== "main";
  }

  // ===== KID-FRIENDLY 3-STEP SIGNAL MEASUREMENT WIZARD (works for ALL regions!) =====
  function renderMeasureWizard(meta, now) {
    const manualId = meta.manualId;
    const existingCfg = loadCfg(manualId);
    if (existingCfg.red >= 10) presetRed = existingCfg.red;
    if (existingCfg.green >= 5) presetGreen = existingCfg.green;

    const badges = '<span class="sh-badge live">쉬운 시간 재기</span>';
    updateHeader(meta, badges, "딱 2번만 누르면 모두가 이 신호등을 볼 수 있어요");

    const recTimeStr =
      recState.step === 1
        ? ((now - recState.t1) / 1000).toFixed(1) + "초"
        : recState.step === 2
          ? ((now - recState.t2) / 1000).toFixed(1) + "초"
          : "0.0초";

    let bodyHtml = "";

    if (recState.step === 0) {
      const redPresets = [60, 80, 90, 120];
      const greenPresets = [20, 25, 30, 35];
      bodyHtml =
        '<div class="wizard-card">' +
          '<div class="wiz-top-row">' +
            '<span class="wiz-step-pill active">1단계 · 시작</span>' +
            '<button type="button" class="wiz-back-btn" id="wizBackBtn">← 돌아가기</button>' +
          '</div>' +
          '<div class="wiz-question">지금 눈앞의 신호등은<br>무슨 색인가요?</div>' +
          '<div class="wiz-desc">지금 켜진 색을 눌러 주면 바로 시간을 재기 시작해요!</div>' +
          '<div class="wiz-big-pair">' +
            '<button type="button" class="wiz-color-btn red" id="recStartRed">' +
              '<span class="wcb-lamp"></span>' +
              '<span class="wcb-title">빨강불이에요</span>' +
              '<span class="wcb-sub">지금 멈춰 있어요</span>' +
            '</button>' +
            '<button type="button" class="wiz-color-btn green" id="recStartGreen">' +
              '<span class="wcb-lamp"></span>' +
              '<span class="wcb-title">초록불이에요</span>' +
              '<span class="wcb-sub">지금 건널 수 있어요</span>' +
            '</button>' +
          '</div>' +
          '<button type="button" class="wiz-alt-link" id="wizTogglePreset">' +
            (presetOpen ? '숫자로 입력 접기 ▴' : '기다리기 힘들어요 · 초를 직접 고르기 ▾') +
          '</button>' +
          (presetOpen
            ? '<div class="wiz-preset-box">' +
                '<div class="wp-group">' +
                  '<div class="wp-label">빨강불 길이 (보통 80~120초)</div>' +
                  '<div class="wp-chips">' +
                    redPresets.map(v => '<button type="button" class="wp-chip' + (presetRed === v ? ' active' : '') + '" data-pred="' + v + '">' + v + '초</button>').join("") +
                    '<input id="wizRedInput" class="wp-num" type="number" min="10" max="300" value="' + presetRed + '">' +
                  '</div>' +
                '</div>' +
                '<div class="wp-group">' +
                  '<div class="wp-label">초록불 길이 (보통 20~35초)</div>' +
                  '<div class="wp-chips">' +
                    greenPresets.map(v => '<button type="button" class="wp-chip' + (presetGreen === v ? ' active' : '') + '" data-pgreen="' + v + '">' + v + '초</button>').join("") +
                    '<input id="wizGreenInput" class="wp-num" type="number" min="5" max="180" value="' + presetGreen + '">' +
                  '</div>' +
                '</div>' +
                '<div class="wp-label" style="margin-top:2px;">지금 켜진 색을 누르면 바로 저장돼요!</div>' +
                '<div class="mp-row">' +
                  '<button type="button" class="qsync-btn red" id="wizSaveRed"><span class="qdot r"></span>지금 빨강 · 저장</button>' +
                  '<button type="button" class="qsync-btn green" id="wizSaveGreen"><span class="qdot g"></span>지금 초록 · 저장</button>' +
                '</div>' +
              '</div>'
            : '') +
        '</div>';
    } else if (recState.step === 1) {
      const nextIsGreen = recState.firstPhase === "red";
      bodyHtml =
        '<div class="wizard-card running ' + recState.firstPhase + '">' +
          '<div class="wiz-top-row">' +
            '<span class="wiz-step-pill done">① 시작</span>' +
            '<span class="wiz-step-pill active">② 색 바뀔 때 누르기</span>' +
            '<span class="wiz-step-pill">③ 끝</span>' +
          '</div>' +
          '<div class="wiz-question">' + (nextIsGreen ? '초록불로 바뀌는 순간<br>아래 버튼을 눌러 주세요!' : '빨강불로 바뀌는 순간<br>아래 버튼을 눌러 주세요!') + '</div>' +
          '<div class="wiz-stopwatch" id="recTimerVal">' + recTimeStr + '</div>' +
          '<button type="button" class="wiz-action-big ' + (nextIsGreen ? 'green' : 'red') + '" id="recNextBtn">' +
            (nextIsGreen ? '방금 초록불로 바뀌었어요!' : '방금 빨강불로 바뀌었어요!') +
          '</button>' +
          '<button type="button" class="wiz-alt-link" id="recCancelBtn">다시 처음부터 할래요</button>' +
        '</div>';
    } else if (recState.step === 2) {
      const firstSec = Math.max(1, Math.round((recState.t2 - recState.t1) / 1000));
      const finalIsRed = recState.firstPhase === "red";
      bodyHtml =
        '<div class="wizard-card running ' + (finalIsRed ? 'green' : 'red') + '">' +
          '<div class="wiz-top-row">' +
            '<span class="wiz-step-pill done">① ' + (finalIsRed ? '빨강 ' : '초록 ') + firstSec + '초</span>' +
            '<span class="wiz-step-pill active">③ 마지막 한 번!</span>' +
          '</div>' +
          '<div class="wiz-question">거의 다 됐어요!<br>다시 ' + (finalIsRed ? '빨강불' : '초록불') + '이 되면 눌러 주세요</div>' +
          '<div class="wiz-stopwatch" id="recTimerVal">' + recTimeStr + '</div>' +
          '<button type="button" class="wiz-action-big ' + (finalIsRed ? 'red' : 'green') + '" id="recNextBtn">' +
            (finalIsRed ? '다시 빨강불! 측정 끝내기' : '다시 초록불! 측정 끝내기') +
          '</button>' +
          '<button type="button" class="wiz-alt-link" id="recCancelBtn">취소하기</button>' +
        '</div>';
    } else {
      const rVal = recState.red || 90;
      const gVal = recState.green || 30;
      const snapR = Math.max(10, Math.min(300, Math.round(rVal / 5) * 5));
      const snapG = Math.max(5, Math.min(180, Math.round(gVal / 5) * 5));
      const canSnap5 = (rVal !== snapR || gVal !== snapG);
      bodyHtml =
        '<div class="wizard-card">' +
          '<div class="wiz-top-row">' +
            '<span class="wiz-step-pill done">측정 완료</span>' +
            '<span class="wiz-step-pill active">숫자 다듬기 (총 ' + (rVal + gVal) + '초)</span>' +
          '</div>' +
          '<div class="wiz-question">측정한 시간을 확인해 주세요</div>' +
          '<div class="wiz-desc">버튼을 조금 일찍/늦게 눌러 1초 어긋났다면 저장 전에 다듬을 수 있어요.</div>' +
          '<div class="wiz-tune-grid">' +
            '<div class="wiz-tune-row red">' +
              '<span class="wtr-label">빨강불</span>' +
              '<div class="wtr-ctrl">' +
                '<button type="button" class="wtr-btn" id="recRedMinus">-1</button>' +
                '<strong class="wtr-val">' + rVal + '초</strong>' +
                '<button type="button" class="wtr-btn" id="recRedPlus">+1</button>' +
              '</div>' +
            '</div>' +
            '<div class="wiz-tune-row green">' +
              '<span class="wtr-label">초록불</span>' +
              '<div class="wtr-ctrl">' +
                '<button type="button" class="wtr-btn" id="recGreenMinus">-1</button>' +
                '<strong class="wtr-val">' + gVal + '초</strong>' +
                '<button type="button" class="wtr-btn" id="recGreenPlus">+1</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
          (canSnap5
            ? '<button type="button" class="wiz-snap5-btn" id="recSnap5Btn">5초 단위로 깔끔하게 맞추기 (' + snapR + '초 / ' + snapG + '초)</button>'
            : '') +
          '<button type="button" class="wiz-action-big green" id="recSaveBtn">이 시간으로 저장하고 공유하기</button>' +
          '<button type="button" class="wiz-alt-link" id="recCancelBtn">다시 측정할래요</button>' +
        '</div>';
    }

    bodyEl.innerHTML = bodyHtml;

    bodyEl.querySelector("#wizBackBtn")?.addEventListener("click", () => {
      stopRecorder();
      viewMode = "main";
      render(Date.now(), true);
    });

    const beginRec = (firstPhase) => {
      if (navigator.vibrate) try { navigator.vibrate(25); } catch {}
      recState = { step: 1, firstPhase, t1: Date.now(), t2: 0 };
      clearInterval(recTicker);
      recTicker = setInterval(() => {
        const el = document.getElementById("recTimerVal");
        if (!el || recState.step === 0 || recState.step >= 3) return;
        const baseT = recState.step === 1 ? recState.t1 : recState.t2;
        el.textContent = ((Date.now() - baseT) / 1000).toFixed(1) + "초";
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
      const tNow = Date.now();
      if (navigator.vibrate) try { navigator.vibrate(35); } catch {}
      if (recState.step === 1) {
        recState.t2 = tNow;
        recState.step = 2;
        render(tNow, true);
      } else if (recState.step === 2) {
        const d1 = Math.round((recState.t2 - recState.t1) / 1000);
        const d2 = Math.round((tNow - recState.t2) / 1000);
        const r = Math.max(10, Math.min(300, recState.firstPhase === "red" ? d1 : d2));
        const g = Math.max(5, Math.min(180, recState.firstPhase === "green" ? d1 : d2));
        clearInterval(recTicker);
        recTicker = null;
        recState.t3 = tNow;
        recState.red = r;
        recState.green = g;
        recState.step = 3;
        render(tNow, true);
      }
    });

    bodyEl.querySelector("#recRedMinus")?.addEventListener("click", () => {
      recState.red = Math.max(10, (recState.red || 90) - 1);
      render(Date.now(), true);
    });
    bodyEl.querySelector("#recRedPlus")?.addEventListener("click", () => {
      recState.red = Math.min(300, (recState.red || 90) + 1);
      render(Date.now(), true);
    });
    bodyEl.querySelector("#recGreenMinus")?.addEventListener("click", () => {
      recState.green = Math.max(5, (recState.green || 30) - 1);
      render(Date.now(), true);
    });
    bodyEl.querySelector("#recGreenPlus")?.addEventListener("click", () => {
      recState.green = Math.min(180, (recState.green || 30) + 1);
      render(Date.now(), true);
    });
    bodyEl.querySelector("#recSnap5Btn")?.addEventListener("click", () => {
      recState.red = Math.max(10, Math.min(300, Math.round((recState.red || 90) / 5) * 5));
      recState.green = Math.max(5, Math.min(180, Math.round((recState.green || 30) / 5) * 5));
      render(Date.now(), true);
    });
    bodyEl.querySelector("#recSaveBtn")?.addEventListener("click", () => {
      const r = Math.max(10, Math.min(300, Number(recState.red) || 90));
      const g = Math.max(5, Math.min(180, Number(recState.green) || 30));
      const anchorTs = typeof recState.t3 === "number" ? recState.t3 : Date.now();
      saveCfg(manualId, r, g, true);
      saveAnchor(manualId, recState.firstPhase, anchorTs);
      if (meta.isApiRegion) store.selected.manualOverride = true;
      stopRecorder();
      viewMode = "main";
      showToast("고마워요! 모두가 이 신호등(" + r + "초/" + g + "초)을 볼 수 있어요");
      render(Date.now(), true);
    });

    bodyEl.querySelector("#wizTogglePreset")?.addEventListener("click", () => {
      presetOpen = !presetOpen;
      render(Date.now(), true);
    });

    bodyEl.querySelectorAll("[data-pred]").forEach(btn => {
      btn.addEventListener("click", () => {
        presetRed = Number(btn.dataset.pred);
        render(Date.now(), true);
      });
    });
    bodyEl.querySelectorAll("[data-pgreen]").forEach(btn => {
      btn.addEventListener("click", () => {
        presetGreen = Number(btn.dataset.pgreen);
        render(Date.now(), true);
      });
    });

    const savePreset = (phase) => {
      const rEl = bodyEl.querySelector("#wizRedInput");
      const gEl = bodyEl.querySelector("#wizGreenInput");
      const r = Math.max(10, Math.min(300, Number(rEl?.value || presetRed)));
      const g = Math.max(5, Math.min(180, Number(gEl?.value || presetGreen)));
      if (Number.isNaN(r) || Number.isNaN(g)) return;
      presetRed = r;
      presetGreen = g;
      saveCfg(manualId, r, g, true);
      saveAnchor(manualId, phase);
      if (meta.isApiRegion) store.selected.manualOverride = true;
      presetOpen = false;
      viewMode = "main";
      showToast("저장 완료! 모두가 이 신호등을 바로 볼 수 있어요");
      render(Date.now(), true);
    };

    bodyEl.querySelector("#wizSaveRed")?.addEventListener("click", () => savePreset("red"));
    bodyEl.querySelector("#wizSaveGreen")?.addEventListener("click", () => savePreset("green"));
  }

  // ===== ERROR REPORT & SIMPLE FIX MENU (works for ALL regions!) =====
  function renderFixMenu(meta, now) {
    const manualId = meta.manualId;
    const manualSt = getManualStateForCw({ id: manualId }, now);
    const hasManual = !!(manualSt.anchor || manualSt.hasCycle);
    const members = !meta.isApiRegion ? getGroupMembers(meta.id) : [];
    const todRecs = loadTodForId(manualId);
    const curSlot = getTodSlot(now);

    updateHeader(meta, '<span class="sh-badge warn">오류 · 수정</span>', "어떤 부분을 고칠까요?");

    const todHtml = ["morning", "day", "evening", "night"].map(slot => {
      const rec = todRecs[slot];
      const ok = rec && rec.red >= 10 && rec.green >= 5;
      return (
        '<div class="tod-pill' + (slot === curSlot ? " current" : "") + (ok ? " saved" : "") + '">' +
          '<span class="tp-name">' + TOD_LABELS[slot] + '</span>' +
          '<span class="tp-val">' + (ok ? rec.red + "/" + rec.green + "초" : "—") + '</span>' +
        '</div>'
      );
    }).join("");

    bodyEl.innerHTML =
      '<div class="fix-menu">' +
        '<div class="wiz-top-row" style="margin-bottom:2px;">' +
          '<span style="font-size:12.5px;font-weight:800;color:var(--text-sub);">원하는 항목을 눌러 주세요</span>' +
          '<button type="button" class="wiz-back-btn" id="fixBackBtn">← 돌아가기</button>' +
        '</div>' +

        '<button type="button" class="fix-card-btn primary" id="fixMeasureBtn">' +
          '<span class="fc-icon">1</span>' +
          '<span class="fc-copy">' +
            '<span class="fc-title">신호 시간 직접 재서 고치기</span>' +
            '<span class="fc-desc">버튼 2번만 누르면 정확한 시간으로 바로 바뀌어요</span>' +
          '</span>' +
          '<span class="fc-arrow">›</span>' +
        '</button>' +

        (!meta.isApiRegion && hasManual
          ? '<div class="quick-sync-box" style="margin:2px 0;">' +
              '<div class="qsb-label">실제 신호등과 색이 다르면 한 번 눌러 바로 맞추기</div>' +
              '<div class="quick-sync-row">' +
                '<button type="button" class="qsync-btn green" id="fixSyncGreen"><span class="qdot g"></span>지금 초록불!</button>' +
                '<button type="button" class="qsync-btn red" id="fixSyncRed"><span class="qdot r"></span>지금 빨강불!</button>' +
              '</div>' +
            '</div>'
          : '') +

        (meta.isApiRegion
          ? '<button type="button" class="fix-card-btn" id="fixRefreshApiBtn">' +
              '<span class="fc-icon">↻</span>' +
              '<span class="fc-copy">' +
                '<span class="fc-title">' + (store.selected.manualOverride ? '공공 실시간 신호로 되돌리기' : '실시간 정보 다시 받아오기') + '</span>' +
                '<span class="fc-desc">서버에서 최신 신호등 정보를 새로 불러와요</span>' +
              '</span>' +
              '<span class="fc-arrow">›</span>' +
            '</button>'
          : '') +

        (!meta.isApiRegion
          ? '<button type="button" class="fix-card-btn" id="fixMoveBtn">' +
              '<span class="fc-icon">◎</span>' +
              '<span class="fc-copy">' +
                '<span class="fc-title">신호등 위치 옮기기</span>' +
                '<span class="fc-desc">위치가 어긋났다면 가운데 조준선으로 쉽게 옮겨요</span>' +
              '</span>' +
              '<span class="fc-arrow">›</span>' +
            '</button>' +
            '<button type="button" class="fix-card-btn" id="fixGroupBtn">' +
              '<span class="fc-icon">+</span>' +
              '<span class="fc-copy">' +
                '<span class="fc-title">같이 바뀌는 신호등 묶기' + (members.length > 1 ? ' (' + members.length + '곳 연결됨)' : '') + '</span>' +
                '<span class="fc-desc">옆 횡단보도와 동시에 초록불이 켜지면 하나로 묶어요</span>' +
              '</span>' +
              '<span class="fc-arrow">›</span>' +
            '</button>'
          : '') +

        (hasManual
          ? '<div class="mp-block" style="padding:10px;">' +
              '<div class="mp-title"><span>시간대별 저장된 주기</span><span class="mp-sub">출근·낮·퇴근·심야 자동 구분</span></div>' +
              '<div class="tod-grid">' + todHtml + '</div>' +
            '</div>'
          : '') +

        '<div class="mp-row" style="margin-top:2px;">' +
          '<button type="button" class="mp-action-btn' + (resetArmed ? " armed" : "") + '" id="fixResetBtn"' + (!hasManual ? ' disabled' : '') + '>' +
            (resetArmed ? '한 번 더 누르면 초기화!' : '측정 시간 지우기') +
          '</button>' +
          (!meta.isApiRegion
            ? '<button type="button" class="mp-action-btn danger" id="fixHideBtn">없는 신호등 숨기기</button>'
            : '') +
        '</div>' +
        (isMyCustomCrosswalk(meta.item)
          ? '<button type="button" class="mp-action-btn danger" id="fixDeleteCustomBtn" style="width:100%;margin-top:6px;">내가 만든 신호등 삭제</button>'
          : '') +
      '</div>';

    bodyEl.querySelector("#fixBackBtn")?.addEventListener("click", () => {
      disarmReset();
      viewMode = "main";
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixMeasureBtn")?.addEventListener("click", () => {
      disarmReset();
      viewMode = "measure";
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixSyncGreen")?.addEventListener("click", () => {
      disarmReset();
      const cal = syncAndAutoCalibrateAnchor(manualId, "green");
      showToast(
        cal
          ? "지금 초록불로 맞추고 주기를 " + (cal.deltaTotal > 0 ? "+" : "") + cal.deltaTotal + "초 자동 보정했어요 (총 " + (cal.red + cal.green) + "초)"
          : "지금 초록불로 맞췄어요! (모든 기기 공유)"
      );
      viewMode = "main";
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixSyncRed")?.addEventListener("click", () => {
      disarmReset();
      const cal = syncAndAutoCalibrateAnchor(manualId, "red");
      showToast(
        cal
          ? "지금 빨강불로 맞추고 주기를 " + (cal.deltaTotal > 0 ? "+" : "") + cal.deltaTotal + "초 자동 보정했어요 (총 " + (cal.red + cal.green) + "초)"
          : "지금 빨강불로 맞췄어요! (모든 기기 공유)"
      );
      viewMode = "main";
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixRefreshApiBtn")?.addEventListener("click", () => {
      store.selected.manualOverride = false;
      viewMode = "main";
      if (meta.region === "seoul") {
        showToast("최신 실시간 신호를 새로 받아오는 중…");
        fetchSeoulLive(meta.id, { force: true });
      } else if (meta.region === "ulsan") {
        showToast("최신 실시간 신호를 새로 받아오는 중…");
        pollUlsanLive({ force: true });
      }
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixMoveBtn")?.addEventListener("click", () => {
      if (onStartMove) onStartMove(meta.id);
    });

    bodyEl.querySelector("#fixGroupBtn")?.addEventListener("click", () => openGroupModal(meta.item));

    bodyEl.querySelector("#fixResetBtn")?.addEventListener("click", () => {
      if (!resetArmed) {
        resetArmed = true;
        clearTimeout(resetArmTimer);
        resetArmTimer = setTimeout(() => {
          resetArmed = false;
          render(Date.now(), true);
        }, 3000);
        render(Date.now(), true);
        return;
      }
      disarmReset();
      const cnt = resetSignal(manualId);
      store.selected.manualOverride = false;
      viewMode = "main";
      showToast(cnt > 1 ? "묶인 " + cnt + "곳의 시간을 초기화했어요" : "측정 시간을 초기화했어요");
      render(Date.now(), true);
    });

    bodyEl.querySelector("#fixHideBtn")?.addEventListener("click", () => {
      const h = loadHiddenSet();
      h.add(meta.id);
      saveHiddenSet(h);
      submitMissingReport(meta.id);
      close();
      showToast("내 화면에서 숨겼고, 없음 제보가 기록됐어요");
    });

    let deleteCustomArmed = false;
    bodyEl.querySelector("#fixDeleteCustomBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      if (!deleteCustomArmed) {
        deleteCustomArmed = true;
        btn.classList.add("armed");
        btn.textContent = "한 번 더 누르면 영구 삭제!";
        setTimeout(() => {
          deleteCustomArmed = false;
          if (btn.isConnected) {
            btn.classList.remove("armed");
            btn.textContent = "내가 만든 신호등 삭제";
          }
        }, 3000);
        return;
      }
      if (deleteMyCustomCrosswalk(meta.id)) {
        close();
        showToast("내가 만든 신호등을 삭제했어요");
      }
    });
  }

  // ===== INTERSECTION MAIN VIEW (Seoul / Ulsan) =====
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

    const manualSt = getManualStateForCw({ id: meta.manualId }, now);
    const useManual = store.selected.manualOverride || (!extracted.hasData && !!manualSt.anchor);
    if (useManual) {
      renderManualSheet(
        {
          ...meta,
          item: {
            id: meta.manualId,
            name: meta.name,
            dong: REGIONS[meta.region].fullName + " · 직접 측정",
            isIntersection: true,
            signalType: store.signalMode,
            custom: true,
          },
        },
        now,
        forceDom
      );
      return;
    }

    const hasPed = extracted.signals.some(s => s.isPed);
    const hasCar = extracted.signals.some(s => !s.isPed);
    const rg = REGIONS[meta.region];

    const seoulErr = isSeoul ? getSeoulError(meta.id) : null;
    const trustBadge =
      extracted.source === "live"
        ? '<span class="sh-badge live">실시간</span>'
        : extracted.source === "learned"
          ? '<span class="sh-badge learned">자동 예상</span>'
          : seoulErr
            ? '<span class="sh-badge muted">' + (seoulErr.status === 429 ? "호출 제한" : "연결 실패") + '</span>'
            : '<span class="sh-badge muted">확인 중</span>';

    const typeBadge =
      hasPed && hasCar
        ? '<span class="sh-badge neutral">보행·차량</span>'
        : hasPed
          ? '<span class="sh-badge ped">보행</span>'
          : '<span class="sh-badge car">차량</span>';

    const subText =
      rg.fullName +
      (extracted.updatedAt ? " · " + fmtCalTime(extracted.updatedAt, now) + " (" + fmtAgeSec(extracted.updatedAt, now) + ")" : "");

    const isPedMode = store.signalMode === "ped";
    const modeMatches = extracted.signals.filter(s => (isPedMode ? s.isPed : !s.isPed));
    const modeMismatch = extracted.hasData && modeMatches.length === 0 && !store.selected.allowOtherMode;

    // Pick focused signal (never silently fall back to car signal in ped mode)
    let focused = null;
    if (extracted.signals.length && !modeMismatch) {
      if (store.selected.focusSignalKey) {
        focused = extracted.signals.find(s => s.key === store.selected.focusSignalKey) || null;
      }
      if (!focused && store.selected.focusDirKey) {
        focused =
          extracted.signals.find(s => s.dirKey === store.selected.focusDirKey && (isPedMode ? s.isPed : !s.isPed)) ||
          (store.selected.allowOtherMode ? extracted.signals.find(s => s.dirKey === store.selected.focusDirKey) : null) ||
          null;
      }
      if (!focused) {
        const pool = modeMatches.length ? modeMatches : extracted.signals;
        focused = pool.find(s => s.phase === "green") || pool.find(s => s.phase === "yellow") || pool[0];
      }
      if (focused) {
        store.selected.focusSignalKey = focused.key;
        store.selected.focusDirKey = focused.dirKey;
      }
    }

    if (isSeoul && extracted.source === "live" && focused && focused.sec === 0) {
      const lastFetched = store.seoulLive[meta.id]?.fetchedAt || 0;
      if (now - lastFetched > 5000) {
        fetchSeoulLive(meta.id, { force: true });
      }
    }

    const miniSummary = focused
      ? {
          phase: focused.phase,
          text:
            focused.dir.short +
            " " +
            focused.label +
            " · " +
            (focused.phase === "green" ? "초록" : focused.phase === "yellow" ? "노랑" : "빨강") +
            (focused.sec != null ? (focused.sec === 0 ? " 곧 전환" : " " + focused.sec + "초") : ""),
        }
      : null;

    updateHeader(meta, typeBadge + trustBadge, subText, miniSummary);

    if (store.alertTarget && store.alertTarget.region === meta.region && store.alertTarget.id === meta.id) {
      const targetSig = extracted.signals.find(s => s.key === store.alertTarget.dirKey) || focused;
      if (targetSig) evaluateSignalAlert(targetSig.phase, targetSig.sec, showToast);
    }

    const domKey = [
      "ix",
      meta.region,
      meta.id,
      extracted.source,
      modeMismatch ? "mismatch:" + store.signalMode : "ok",
      seoulErr ? "err:" + seoulErr.status : "noerr",
      focused ? focused.key + ":" + focused.phase + ":" + focused.sec : "none",
      extracted.signals.map(s => s.key + s.phase + (s.sec ?? "")).join(","),
      store.alertTarget ? store.alertTarget.id + store.alertTarget.dirKey : "",
      store.gps.active ? Math.round(store.gps.lat * 10000) + ":" + Math.round(store.gps.lng * 10000) : "nogps",
    ].join("|");

    if (!forceDom && domKey === lastRenderKey) return;
    lastRenderKey = domKey;

    if (modeMismatch) {
      const wantPed = isPedMode;
      bodyEl.innerHTML =
        '<div class="empty-cta-card">' +
          '<div class="ecc-title">' + (wantPed ? "이 교차로는 보행자 실시간 신호가 없어요" : "이 교차로는 차량 실시간 신호가 없어요") + '</div>' +
          '<div class="ecc-desc">' + (wantPed ? "차량 신호만 제공되는 곳이에요. 차량 신호를 확인하거나 보행 신호를 직접 재서 공유할 수 있어요." : "보행 신호만 제공되는 곳이에요.") + '</div>' +
          '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">' +
            '<button type="button" class="btn primary ecc-btn" id="shViewOtherModeBtn">' + (wantPed ? "차량 신호 보기" : "보행 신호 보기") + '</button>' +
            (wantPed ? '<button type="button" class="btn ghost ecc-btn" id="shStartMeasureBtn">보행 신호 직접 재기</button>' : '') +
          '</div>' +
        '</div>';

      bodyEl.querySelector("#shViewOtherModeBtn")?.addEventListener("click", () => {
        store.selected.allowOtherMode = true;
        store.signalMode = wantPed ? "car" : "ped";
        store.emit("mode:changed", { mode: store.signalMode });
        render(Date.now(), true);
      });
      bodyEl.querySelector("#shStartMeasureBtn")?.addEventListener("click", () => {
        viewMode = "measure";
        render(Date.now(), true);
      });
      return;
    }

    if (!extracted.hasData) {
      const fetchDone = isSeoul ? (store.seoulLive[meta.id] !== undefined || !!seoulErr) : store.ulsanFetchedAt > 0;
      if (seoulErr) {
        const errTitle = seoulErr.status === 429
          ? "서울 실시간 API 호출 한도에 도달했어요"
          : seoulErr.status === 408
            ? "실시간 신호 응답이 지연되고 있어요"
            : "실시간 신호를 불러오지 못했어요";
        const errDesc = seoulErr.status === 429
          ? "잠시 후 다시 시도하거나, 직접 재서 공유하면 바로 이용할 수 있어요."
          : "네트워크나 공공 API 서버 상태 때문일 수 있어요. 다시 시도해 보세요.";
        bodyEl.innerHTML =
          '<div class="empty-cta-card">' +
            '<div class="ecc-title">' + errTitle + '</div>' +
            '<div class="ecc-desc">' + errDesc + '</div>' +
            '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">' +
              '<button type="button" class="btn primary ecc-btn" id="shRetryApiBtn">다시 시도</button>' +
              '<button type="button" class="btn ghost ecc-btn" id="shStartMeasureBtn">직접 재서 공유하기</button>' +
            '</div>' +
          '</div>';
        bodyEl.querySelector("#shRetryApiBtn")?.addEventListener("click", () => {
          fetchSeoulLive(meta.id, { force: true });
          render(Date.now(), true);
        });
        bodyEl.querySelector("#shStartMeasureBtn")?.addEventListener("click", () => {
          viewMode = "measure";
          render(Date.now(), true);
        });
        return;
      }

      bodyEl.innerHTML = fetchDone
        ? '<div class="empty-cta-card">' +
            '' +
            '<div class="ecc-title">아직 실시간 정보가 없는 신호등이에요</div>' +
            '<div class="ecc-desc">신호 색이 바뀔 때 버튼 2번만 누르면<br>지금부터 모두가 남은 시간을 볼 수 있어요!</div>' +
            '<button type="button" class="btn primary ecc-btn" id="shStartMeasureBtn">10초 만에 직접 재서 공유하기</button>' +
          '</div>'
        : '<div class="sh-empty"><div class="sh-spinner"></div><div>신호등 시간을 불러오고 있어요…</div></div>';

      bodyEl.querySelector("#shStartMeasureBtn")?.addEventListener("click", () => {
        viewMode = "measure";
        render(Date.now(), true);
      });
      return;
    }

    let heroHtml = "";
    if (focused) {
      const soon = focused.sec != null && focused.sec <= 5;
      const alertOn = isAlertActiveFor(meta.region, meta.id, focused.key);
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

      const headline = friendlyPhaseHeadline(focused.phase, focused.isPed, focused.sec);
      const subMsg =
        focused.sec != null
          ? friendlyCountdownSub(focused.phase, focused.sec)
          : "남은 시간 정보가 제공되지 않아요";

      heroHtml =
        '<div class="led-hero ' + focused.phase + (soon ? " soon" : "") + '">' +
          '<div class="led-hero-top">' +
            '<span class="led-dir-chip">' + escapeHtml(focused.dir.label + "쪽 · " + focused.label) + '</span>' +
            '<button type="button" class="alert-toggle-btn' + (alertOn ? " active" : "") + '" id="shAlertBtn">' +
              (alertOn ? "알림 켜짐" : "초록불 알림") +
            '</button>' +
          '</div>' +
          '<div class="led-main-row">' +
            '<div class="led-lamp-box">' + iconSvg + '</div>' +
            '<div class="led-readout">' +
              '<div class="led-phase-label">' + escapeHtml(headline) + '</div>' +
              '<div class="led-digits">' + (focused.sec != null ? fmtSec(focused.sec) : "—") + '</div>' +
              '<div class="led-sub">' + escapeHtml(subMsg) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="led-bar"><div class="led-bar-fill" style="width:' + pct + '%;"></div></div>' +
          walkHtml +
        '</div>';
    }

    // 3x3 Intersection Compass Diagram
    const byDir = new Map();
    for (const s of extracted.signals) {
      if (!byDir.has(s.dirKey)) byDir.set(s.dirKey, []);
      byDir.get(s.dirKey).push(s);
    }

    const cells = Array.from({ length: 9 }, () => null);
    for (const d of DIRS) {
      const list = byDir.get(d.k);
      if (list && list.length) cells[d.row * 3 + d.col] = { dir: d, list };
    }

    const gridHtml =
      '<div class="compass-section">' +
        '<div class="section-label-row">' +
          '<span>내가 건널 방향을 눌러 크게 보세요</span>' +
          '<span class="compass-north">북쪽 ↑</span>' +
        '</div>' +
        '<div class="compass-grid">' +
          cells.map((cell, idx) => {
            if (idx === 4) {
              return '<div class="compass-center"><div class="cc-cross"></div><span class="cc-text">사거리</span></div>';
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
                        '<span class="cc-sec">' + (s.sec != null ? s.sec + "초" : "·") + '</span>' +
                      '</button>'
                    );
                  }).join("") +
                '</div>' +
              '</div>'
            );
          }).join("") +
        '</div>' +
      '</div>';

    const footerInfoHtml =
      '<div class="sh-footer-note">공공 실시간 신호가 자동 연결된 곳이에요</div>';

    bodyEl.innerHTML = heroHtml + gridHtml + footerInfoHtml;

    bodyEl.querySelector("#shAlertBtn")?.addEventListener("click", () => {
      if (!focused) return;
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

    bodyEl.querySelectorAll("[data-sigkey]").forEach(btn => {
      btn.addEventListener("click", () => {
        const sig = extracted.signals.find(s => s.key === btn.dataset.sigkey);
        if (!sig) return;
        store.selected.focusSignalKey = sig.key;
        store.selected.focusDirKey = sig.dirKey;
        render(Date.now(), true);
      });
    });
  }

  // ===== MANUAL / COMMUNITY SIGNAL MAIN VIEW (Anyang, Custom, or Manual Override) =====
  function renderManualSheet(meta, now, forceDom) {
    const cw = meta.item;
    const manualId = meta.manualId;
    const st = getManualStateForCw({ id: manualId }, now);
    const isSet = !!st.anchor;
    const hasTimer = !!(st.anchor && st.hasCycle && st.remaining != null);
    const phase = isSet ? st.phase : "unset";
    const soon = hasTimer && st.remaining <= 5;
    const isPed = cw.signalType !== "car";
    const members = !meta.isApiRegion ? getGroupMembers(cw.id) : [];

    const trustBadge = hasTimer
      ? (st.slotMatch
          ? '<span class="sh-badge live">직접 측정</span>'
          : '<span class="sh-badge warn">다시 맞추기 추천</span>')
      : isSet
        ? '<span class="sh-badge warn">색만 기록됨</span>'
        : '<span class="sh-badge muted">시간 없음</span>';

    const kindBadge = isPed
      ? '<span class="sh-badge ped">보행 횡단보도</span>'
      : '<span class="sh-badge car">자동차 신호</span>';

    const subText =
      (cw.dong || "안양 평촌") +
      (cw.length ? " · 길이 " + cw.length : "") +
      (members.length > 1 ? " · " + members.length + "곳 연동" : "");

    const miniSummary = hasTimer
      ? {
          phase,
          text: (phase === "green" ? "초록 " : "빨강 ") + fmtMMSS(st.remaining) + " 남음",
        }
      : { phase, text: isSet ? "색만 기록됨" : "아직 시간 없음" };

    const missingCnt = getMissingReportCount(meta.id);
    const missingBadge = missingCnt >= 2
      ? '<span class="sh-badge warn">없음 제보 ' + missingCnt + '건</span>'
      : '';

    updateHeader(meta, kindBadge + trustBadge + missingBadge, subText, miniSummary);

    if (store.alertTarget && store.alertTarget.region === meta.region && store.alertTarget.id === String(meta.id)) {
      evaluateSignalAlert(phase, st.remaining, showToast);
    }

    const fb = hasTimer ? getSignalFeedback(manualId) : { ok: 0, bad: 0, myVote: null };

    const domKey = [
      "manual",
      manualId,
      phase,
      hasTimer ? fmtMMSS(st.remaining) : "",
      st.cfg.red ?? "",
      st.cfg.green ?? "",
      st.anchor?.ts ?? "",
      fb.ok,
      fb.bad,
      fb.myVote || "",
      members.length,
      store.alertTarget ? store.alertTarget.id : "",
      store.gps.active ? Math.round(store.gps.lat * 10000) + ":" + Math.round(store.gps.lng * 10000) : "nogps",
    ].join("|");

    if (!forceDom && domKey === lastRenderKey) return;
    lastRenderKey = domKey;

    const alertOn = isAlertActiveFor(meta.region, meta.id, "");
    const pct = hasTimer ? Math.max(0, Math.min(100, (st.remaining / st.duration) * 100)) : (isSet ? 100 : 0);

    let subNote = "아래에서 신호 시간을 재서 공유해 보세요";
    if (hasTimer) {
      subNote = st.slotMatch
        ? friendlyCountdownSub(phase, st.remaining) + " (빨강 " + st.cfg.red + "초 / 초록 " + st.cfg.green + "초)"
        : "시간대가 바뀌었어요 · 아래 [시간 다시 재기 · 오류 수정]에서 맞춰 주세요!";
    } else if (isSet) {
      subNote = "몇 초 동안 켜지는지 아직 몰라요 · 아래에서 2번 눌러 재 주세요!";
    }

    let walkHtml = "";
    if (hasTimer && isPed && store.gps.active && store.gps.lat != null) {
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

    const iconSvg = isPed
      ? (phase === "green" ? PED_SVG_GREEN : PED_SVG_RED)
      : bigCarSvg("st", "st");

    const heroHtml =
      '<div class="led-hero ' + phase + (soon ? " soon" : "") + '">' +
        '<div class="led-hero-top">' +
          '<span class="led-dir-chip">' + (isPed ? "보행자 횡단보도" : "자동차 신호등") + '</span>' +
          (hasTimer
            ? '<button type="button" class="alert-toggle-btn' + (alertOn ? " active" : "") + '" id="shAlertBtn">' +
                (alertOn ? "알림 켜짐" : "초록불 알림") +
              '</button>'
            : '') +
        '</div>' +
        '<div class="led-main-row">' +
          '<div class="led-lamp-box">' + iconSvg + '</div>' +
          '<div class="led-readout">' +
            '<div class="led-phase-label">' + escapeHtml(friendlyPhaseHeadline(phase, isPed, st.remaining)) + '</div>' +
            '<div class="led-digits">' + (hasTimer ? fmtMMSS(st.remaining) : "--:--") + '</div>' +
            '<div class="led-sub' + (hasTimer && !st.slotMatch ? " warn" : "") + '">' + escapeHtml(subNote) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="led-bar"><div class="led-bar-fill" style="width:' + pct + '%;"></div></div>' +
        walkHtml +
      '</div>';

    const fbHtml = hasTimer
      ? '<div class="fb-row">' +
          '<span class="fb-label">실제 신호와 맞나요?</span>' +
          '<button type="button" class="fb-btn ok' + (fb.myVote === "ok" ? " voted" : "") + '" id="shFbOk">맞아요' + (fb.ok ? " " + fb.ok : "") + '</button>' +
          '<button type="button" class="fb-btn bad' + (fb.myVote === "bad" ? " voted" : "") + '" id="shFbBad">틀려요' + (fb.bad ? " " + fb.bad : "") + '</button>' +
        '</div>'
      : "";

    const isMine = isMyCustomCrosswalk(meta.item);
    const actionsHtml = !hasTimer
      ? '<button type="button" class="btn primary ecc-btn" id="shStartMeasureBtn">버튼 2번으로 시간 재서 공유하기</button>' +
        '<button type="button" class="fix-entry-btn" id="shOpenFixBtn">위치 옮기기 · 묶기 · 숨기기</button>' +
        (isMine ? '<button type="button" class="mp-action-btn danger" id="shDeleteCustomBtn" style="width:100%;margin-top:6px;">내가 만든 신호등 삭제</button>' : '')
      : fbHtml +
        '<button type="button" class="fix-entry-btn" id="shOpenFixBtn">시간 다시 재기 · 오류 수정</button>' +
        (isMine ? '<button type="button" class="mp-action-btn danger" id="shDeleteCustomBtn" style="width:100%;margin-top:6px;">내가 만든 신호등 삭제</button>' : '');

    bodyEl.innerHTML = heroHtml + actionsHtml;

    let shDelArmed = false;
    bodyEl.querySelector("#shDeleteCustomBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      if (!shDelArmed) {
        shDelArmed = true;
        btn.classList.add("armed");
        btn.textContent = "한 번 더 누르면 영구 삭제!";
        setTimeout(() => {
          shDelArmed = false;
          if (btn.isConnected) {
            btn.classList.remove("armed");
            btn.textContent = "내가 만든 신호등 삭제";
          }
        }, 3000);
        return;
      }
      if (deleteMyCustomCrosswalk(meta.id)) {
        close();
        showToast("내가 만든 신호등을 삭제했어요");
      }
    });

    bodyEl.querySelector("#shFbOk")?.addEventListener("click", () => {
      submitSignalFeedback(manualId, "ok");
      showToast("정확도 확인 감사해요!");
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shFbBad")?.addEventListener("click", () => {
      submitSignalFeedback(manualId, "bad");
      showToast("오류 신고가 기록됐어요. 아래에서 시간을 다시 맞출 수 있어요");
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shAlertBtn")?.addEventListener("click", () => {
      toggleSignalAlert({ region: meta.region, id: meta.id, dirKey: "", name: meta.name, currentPhase: phase }, showToast);
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shStartMeasureBtn")?.addEventListener("click", () => {
      viewMode = "measure";
      render(Date.now(), true);
    });

    bodyEl.querySelector("#shOpenFixBtn")?.addEventListener("click", () => {
      viewMode = "fix";
      render(Date.now(), true);
    });
  }

  // ===== Group Modal =====
  function openGroupModal(curCw) {
    if (!curCw) return;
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
      groupListEl.innerHTML = '<div class="search-empty-hint">근처에 같이 묶을 다른 신호등이 없어요.</div>';
    } else {
      groupListEl.innerHTML =
        '<div style="font-size:12px;color:var(--sky);font-weight:700;margin-bottom:8px;">기준 신호등: ' + escapeHtml(curCw.name) + '</div>' +
        nearby.map(x =>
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
      saveGroupsMap(gmap);
      syncGroupFromLeader(selId, members);
      showToast(members.length + "곳을 [" + store.selected.name + "] 기준으로 묶었어요!");
    } else {
      saveGroupsMap(gmap);
      showToast("신호등 묶기를 해제했어요");
    }
    groupModal.classList.remove("open");
    viewMode = "main";
    render(Date.now(), true);
  });

  // ===== Header Buttons =====
  favBtn.addEventListener("click", () => {
    if (!store.selected) return;
    const added = store.toggleFavorite(store.selected);
    showToast(added ? "★ 즐겨찾기에 저장했어요" : "즐겨찾기에서 뺐어요");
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
      showToast("링크를 복사했어요: " + url.replace(/^https?:\/\//, ""));
    } catch {
      showToast("링크: " + url);
    }
  });

  refreshBtn.addEventListener("click", () => {
    if (!store.selected) return;
    if (store.selected.region === "seoul") {
      showToast("최신 신호를 불러오는 중…");
      fetchSeoulLive(store.selected.id, { force: true });
    } else if (store.selected.region === "ulsan") {
      showToast("최신 신호를 불러오는 중…");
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
    if (meta.isApiRegion && (viewMode === "measure" || viewMode === "fix")) {
      const ext = meta.region === "seoul"
        ? extractSeoulSignals(store.seoulLive[meta.id], store.learnedMem["seoul:" + meta.id], now)
        : extractUlsanSignals(store.ulsanLive[meta.id], store.ulsanPrevLive[meta.id], store.ulsanFetchedAt, store.learnedMem["ulsan:" + meta.id], now);
      if (ext.hasData) viewMode = "main";
    }
    if (viewMode === "measure") {
      lastRenderKey = "";
      renderMeasureWizard(meta, now);
      return;
    }
    if (viewMode === "fix") {
      lastRenderKey = "";
      renderFixMenu(meta, now);
      return;
    }
    if (meta.region === "anyang") renderManualSheet(meta, now, forceDom);
    else renderIntersectionSheet(meta, now, forceDom);
  }

  store.on("seoul:updated", () => { if (viewMode === "main") render(Date.now(), true); });
  store.on("ulsan:updated", () => { if (viewMode === "main") render(Date.now(), true); });
  store.on("anyang:changed", () => { if (viewMode === "main") render(Date.now(), true); });
  store.on("gps:changed", () => { if (viewMode === "main") render(Date.now(), false); });
  store.on("alert:changed", () => { if (viewMode === "main") render(Date.now(), true); });

  return { open, close, tick: (now) => { if (viewMode === "main") render(now, false); } };
}
