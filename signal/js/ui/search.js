import { REGIONS } from "../config.js";
import { searchLocations } from "../search-index.js";
import {
  extractSeoulSignals,
  extractUlsanSignals,
  fmtCalTime,
  fmtSec,
  isUsableLearnedSnapshot,
} from "../signal-engine.js";
import { store } from "../state.js";
import { getManualStateForCw, isAdminHidden } from "../api/firebase.js";
import { getMapCenter, panToLocation } from "../map/kakao-map.js";

function getSearchItemSignal(it, now) {
  const isPed = store.signalMode === "ped";
  if (it.region === "anyang") {
    const cw = store.allCrosswalks.find(x => x.id === it.id);
    if (!cw) return null;
    const st = getManualStateForCw(cw, now);
    if (!st.anchor) return null;
    return { phase: st.phase, sec: st.hasCycle ? st.remaining : null };
  }
  if (it.region === "seoul") {
    const ext = extractSeoulSignals(store.seoulLive[it.id], store.learnedMem["seoul:" + it.id], now);
    if (!ext.hasData) return null;
    const list = ext.signals.filter(s => (isPed ? s.isPed : !s.isPed));
    const pick = list.find(s => s.phase === "green") || list.find(s => s.phase === "yellow") || list[0];
    return pick ? { phase: pick.phase, sec: pick.sec } : null;
  }
  if (it.region === "ulsan") {
    const ext = extractUlsanSignals(
      store.ulsanLive[it.id],
      store.ulsanPrevLive[it.id],
      store.ulsanFetchedAt,
      store.learnedMem["ulsan:" + it.id],
      now
    );
    if (!ext.hasData) return null;
    const list = ext.signals.filter(s => (isPed ? s.isPed : !s.isPed));
    const pick = list.find(s => s.phase === "green") || list.find(s => s.phase === "yellow") || list[0];
    return pick ? { phase: pick.phase, sec: pick.sec } : null;
  }
  return null;
}

function fmtDist(m) {
  if (m == null || !Number.isFinite(m)) return "";
  if (m < 1000) return Math.round(m) + "m";
  return (m / 1000).toFixed(1) + "km";
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function initSearchUI({ onSelectLocation, onEnsureDatasets }) {
  const input = document.getElementById("searchInput");
  const clearBtn = document.getElementById("searchClear");
  const panel = document.getElementById("searchPanel");
  const body = document.getElementById("searchBody");
  if (!input || !panel || !body) return {};

  let open = false;
  let activeIdx = -1;
  let currentItems = [];

  function setOpen(next) {
    open = next;
    panel.hidden = !open;
    panel.classList.toggle("open", open);
    document.body.classList.toggle("search-open", open);
    if (open) {
      if (onEnsureDatasets) onEnsureDatasets();
      renderPanel();
    } else {
      activeIdx = -1;
    }
  }

  function pickItem(item) {
    store.addRecentSearch(item);
    input.value = "";
    clearBtn.hidden = true;
    input.blur();
    setOpen(false);
    if (onSelectLocation) onSelectLocation(item);
  }

  function getRegionStats(regionId) {
    const now = Date.now();
    if (regionId === "seoul") {
      const total = store.seoulMap.length || 2758;
      let ready = 0;
      let latestAt = 0;
      for (const ix of store.seoulMap) {
        const live = store.seoulLive[ix.id];
        const learned = store.learnedMem["seoul:" + ix.id];
        if (live && live.item) {
          ready++;
          if (live.fetchedAt > latestAt) latestAt = live.fetchedAt;
        } else if (isUsableLearnedSnapshot(learned, now)) {
          ready++;
          if (learned.at > latestAt) latestAt = learned.at;
        }
      }
      const pct = Math.round((ready / total) * 100);
      return {
        line1: "실시간 · " + pct + "% 확인",
        line2: latestAt ? fmtCalTime(latestAt, now) + " 갱신" : "보행·차량",
      };
    }
    if (regionId === "ulsan") {
      const total = store.ulsanMap.length || 402;
      const ready = Object.keys(store.ulsanLive).length;
      const pct = ready ? Math.round((ready / total) * 100) : 99;
      return {
        line1: "실시간 · " + pct + "%",
        line2: store.ulsanFetchedAt ? fmtCalTime(store.ulsanFetchedAt, now) + " 갱신" : "차량 신호",
      };
    }
    const anyangList = store.allCrosswalks.filter(c => c.hasSignal !== false || c.custom);
    const total = anyangList.length || 367;
    let ready = 0;
    let latestAt = 0;
    for (const cw of anyangList) {
      const st = getManualStateForCw(cw, now);
      if (st.anchor) {
        ready++;
        if (st.anchor.ts > latestAt) latestAt = st.anchor.ts;
      }
    }
    const pct = total ? Math.round((ready / total) * 100) : 0;
    return {
      line1: ready + "/" + total + " 등록 (" + pct + "%)",
      line2: latestAt ? fmtCalTime(latestAt, now) + " 등록" : "직접 측정",
    };
  }

  function renderPanel() {
    const q = input.value.trim();
    clearBtn.hidden = !q;

    if (!q) {
      currentItems = store.recentSearches.slice(0, 8);
      activeIdx = -1;

      const chipsHtml =
        '<div class="search-section-head"><span>지역 바로가기 · 실시간 현황</span></div>' +
        '<div class="search-region-chips">' +
          Object.values(REGIONS).map(rg => {
            const stats = getRegionStats(rg.id);
            return (
              '<button type="button" class="region-chip" data-region="' + rg.id + '">' +
                '<span class="rc-dot" style="background:' + rg.color + ';"></span>' +
                '<span>' + rg.name + '</span>' +
                '<span class="rc-sub">' + escapeHtml(stats.line1) + '</span>' +
                '<span class="rc-sub">' + escapeHtml(stats.line2) + '</span>' +
              '</button>'
            );
          }).join("") +
        '</div>';

      let recentHtml = "";
      if (currentItems.length) {
        recentHtml =
          '<div class="search-section-head">' +
            '<span>최근 검색</span>' +
            '<button type="button" class="text-link-btn" id="clearRecentBtn">지우기</button>' +
          '</div>' +
          '<div class="search-list">' +
            currentItems.map((it, i) =>
              '<button type="button" class="search-item" data-idx="' + i + '">' +
                '<span class="region-tag ' + it.region + '">' + escapeHtml(it.regionLabel || it.region) + '</span>' +
                '<span class="si-main">' +
                  '<span class="si-name">' + escapeHtml(it.name) + '</span>' +
                  '<span class="si-sub">' + escapeHtml(it.sub) + '</span>' +
                '</span>' +
              '</button>'
            ).join("") +
          '</div>';
      } else {
        recentHtml =
          '<div class="search-empty-hint">교차로 이름, 동/도로명, 초성(예: <b>ㅂㅁㅅㄱㄹ</b>, <b>ㄱㅇㅌ</b>)으로<br>신호등을 바로 찾아보세요.</div>';
      }

      body.innerHTML = chipsHtml + recentHtml;
      bindPanelHandlers();
      return;
    }

    const ref = store.gps.active && store.gps.lat != null
      ? { lat: store.gps.lat, lng: store.gps.lng }
      : getMapCenter();

    currentItems = searchLocations(store.searchIndex, q, ref, 20, store.signalMode)
      .filter(it => !isAdminHidden(it.id) && !isAdminHidden(it.region + "_" + it.id));
    activeIdx = currentItems.length ? 0 : -1;

    const modeLabel = store.signalMode === "ped" ? "보행" : "차량";
    if (!currentItems.length) {
      body.innerHTML = '<div class="search-empty-hint"><b>"' + escapeHtml(q) + '"</b>에 해당하는 ' + modeLabel + ' 신호등을 찾지 못했어요.</div>';
      return;
    }

    const now = Date.now();
    body.innerHTML =
      '<div class="search-section-head"><span>' + modeLabel + ' 검색 결과 ' + currentItems.length + '건</span></div>' +
      '<div class="search-list">' +
        currentItems.map((it, i) => {
          const sig = getSearchItemSignal(it, now);
          const sigHtml = sig
            ? '<span class="si-sig ' + sig.phase + '"><i class="si-dot"></i>' + (sig.sec != null ? fmtSec(sig.sec) : (sig.phase === "green" ? "초록" : sig.phase === "yellow" ? "노랑" : "빨강")) + '</span>'
            : '';
          return (
            '<button type="button" class="search-item' + (i === activeIdx ? " active" : "") + '" data-idx="' + i + '">' +
              '<span class="region-tag ' + it.region + '">' + escapeHtml(it.regionLabel) + '</span>' +
              '<span class="si-main">' +
                '<span class="si-name">' + escapeHtml(it.name) + '</span>' +
                '<span class="si-sub">' + escapeHtml(it.sub) + '</span>' +
              '</span>' +
              sigHtml +
              (it.dist != null ? '<span class="si-dist">' + fmtDist(it.dist) + '</span>' : '') +
            '</button>'
          );
        }).join("") +
      '</div>';

    bindPanelHandlers();
  }

  function bindPanelHandlers() {
    body.querySelectorAll(".region-chip").forEach(btn => {
      btn.addEventListener("click", () => {
        const rg = REGIONS[btn.dataset.region];
        if (!rg) return;
        setOpen(false);
        input.blur();
        panToLocation(rg.center.lat, rg.center.lng, rg.lv);
      });
    });

    const clearRecent = body.querySelector("#clearRecentBtn");
    if (clearRecent) {
      clearRecent.addEventListener("click", () => {
        store.clearRecentSearches();
        renderPanel();
      });
    }

    body.querySelectorAll(".search-item").forEach(btn => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        if (currentItems[idx]) pickItem(currentItems[idx]);
      });
    });
  }

  input.addEventListener("focus", () => setOpen(true));
  input.addEventListener("input", () => {
    if (!open) setOpen(true);
    else renderPanel();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      setOpen(false);
      input.blur();
      return;
    }
    if (!open || !currentItems.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % currentItems.length;
      updateActiveHighlight();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
      updateActiveHighlight();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = currentItems[Math.max(0, activeIdx)];
      if (target) pickItem(target);
    }
  });

  function updateActiveHighlight() {
    body.querySelectorAll(".search-item").forEach((el, idx) => {
      el.classList.toggle("active", idx === activeIdx);
      if (idx === activeIdx) el.scrollIntoView({ block: "nearest" });
    });
  }

  clearBtn.addEventListener("click", () => {
    input.value = "";
    clearBtn.hidden = true;
    input.focus();
    renderPanel();
  });

  document.addEventListener("click", (e) => {
    if (!open) return;
    if (!e.target.closest("#searchWrap")) setOpen(false);
  });

  store.on("datasets:updated", () => {
    if (open && input.value.trim()) renderPanel();
  });

  return { close: () => setOpen(false) };
}
