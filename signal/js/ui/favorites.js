import { PHASE_COLORS, REGIONS } from "../config.js";
import { getManualStateForCw } from "../api/firebase.js";
import { fetchSeoulLive, pollUlsanLive } from "../api/relay.js";
import {
  extractSeoulSignals,
  extractUlsanSignals,
  fmtMMSS,
  fmtSec,
} from "../signal-engine.js";
import { store } from "../state.js";

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getFavoriteLiveSummary(fav, now) {
  if (fav.region === "anyang") {
    const cw = store.allCrosswalks.find(c => String(c.id) === String(fav.id));
    if (!cw) return { phase: "unset", label: "미측정", timeTxt: "--:--", source: "미측정" };
    const st = getManualStateForCw(cw, now);
    if (st.anchor && st.hasCycle && st.remaining != null) {
      return {
        phase: st.phase,
        label: st.phase === "green" ? "초록" : "빨강",
        timeTxt: fmtMMSS(st.remaining),
        source: st.slotMatch ? "실측" : "시간대 경과",
      };
    }
    if (st.anchor) {
      return { phase: st.phase, label: st.phase === "green" ? "초록" : "빨강", timeTxt: "주기 없음", source: "색만 기록" };
    }
    return { phase: "unset", label: "미측정", timeTxt: "--:--", source: "미측정" };
  }

  if (fav.region === "seoul") {
    const ext = extractSeoulSignals(store.seoulLive[fav.id], store.learnedMem["seoul:" + fav.id], now);
    if (!ext.hasData) return { phase: "unset", label: "조회 필요", timeTxt: "탭하여 확인", source: "대기" };
    const ped = ext.signals.filter(s => s.isPed);
    const list = ped.length ? ped : ext.signals;
    const pick = list.find(s => s.phase === "green") || list.find(s => s.phase === "yellow") || list[0];
    return {
      phase: pick.phase,
      label: pick.dir.short + " " + pick.label,
      timeTxt: fmtSec(pick.sec),
      source: ext.source === "live" ? "실시간" : "학습 예측",
    };
  }

  if (fav.region === "ulsan") {
    const ext = extractUlsanSignals(
      store.ulsanLive[fav.id],
      store.ulsanPrevLive[fav.id],
      store.ulsanFetchedAt,
      store.learnedMem["ulsan:" + fav.id],
      now
    );
    if (!ext.hasData) return { phase: "unset", label: "조회 필요", timeTxt: "탭하여 확인", source: "대기" };
    const pick = ext.signals.find(s => s.phase === "green") || ext.signals.find(s => s.phase === "yellow") || ext.signals[0];
    return {
      phase: pick.phase,
      label: pick.dir.short + " " + pick.label,
      timeTxt: fmtSec(pick.sec),
      source: ext.source === "live" ? "실시간" : "학습 예측",
    };
  }

  return { phase: "unset", label: "대기", timeTxt: "--", source: "" };
}

export function initFavoritesUI({ onOpenFavorite, showToast }) {
  const drawer = document.getElementById("favDrawer");
  const listEl = document.getElementById("favList");
  const countBadge = document.getElementById("favCountBadge");
  const btnOpen = document.getElementById("btnFavDrawer");
  const btnClose = document.getElementById("closeFavDrawer");
  const btnRefresh = document.getElementById("refreshFavBtn");

  if (!drawer || !listEl) return { refresh: () => {} };

  function updateBadge() {
    if (!countBadge) return;
    const n = store.favorites.length;
    countBadge.textContent = String(n);
    countBadge.hidden = n === 0;
  }

  function open() {
    store.favoritesOpen = true;
    drawer.classList.add("open");
    render();
    // Refresh Ulsan if any Ulsan favorite exists
    if (store.favorites.some(f => f.region === "ulsan") && !Object.keys(store.ulsanLive).length) {
      pollUlsanLive({ force: true });
    }
    // Load learned/live for up to 3 Seoul favorites without burning quota if learned exists
    let cnt = 0;
    for (const f of store.favorites) {
      if (f.region === "seoul" && !store.seoulLive[f.id] && cnt < 3) {
        fetchSeoulLive(f.id, { force: false });
        cnt++;
      }
    }
  }

  function close() {
    store.favoritesOpen = false;
    drawer.classList.remove("open");
  }

  let lastDeletedFav = null;
  let undoTimer = null;

  function render(now = Date.now()) {
    updateBadge();
    if (!store.favoritesOpen) return;

    const undoHtml = lastDeletedFav
      ? '<div class="fav-undo-bar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;margin-bottom:8px;border-radius:10px;background:rgba(255,255,255,0.08);font-size:12px;">' +
          '<span><b>' + escapeHtml(lastDeletedFav.name) + '</b> 삭제됨</span>' +
          '<button type="button" class="text-link-btn" id="favUndoBtn" style="color:var(--sky);font-weight:800;">실행 취소</button>' +
        '</div>'
      : '';

    const bindUndo = () => {
      listEl.querySelector("#favUndoBtn")?.addEventListener("click", () => {
        if (!lastDeletedFav) return;
        const restore = lastDeletedFav;
        lastDeletedFav = null;
        clearTimeout(undoTimer);
        store.toggleFavorite(restore);
        showToast("즐겨찾기를 되돌렸어요");
        render();
      });
    };

    if (!store.favorites.length) {
      listEl.innerHTML =
        undoHtml +
        '<div class="fav-empty">' +
          '<div class="fav-empty-icon">★</div>' +
          '<div class="fav-empty-title">아직 즐겨찾기한 신호등이 없어요</div>' +
          '<div class="fav-empty-desc">자주 건너는 횡단보도나 교차로를 열어<br>오른쪽 위 <b>★</b> 버튼을 누르면 여기서 한눈에 볼 수 있어요.</div>' +
        '</div>';
      bindUndo();
      return;
    }

    listEl.innerHTML = undoHtml + store.favorites.map((fav, idx) => {
      const sum = getFavoriteLiveSummary(fav, now);
      const col = PHASE_COLORS[sum.phase]?.main || "#94a3b8";
      const rg = REGIONS[fav.region];
      return (
        '<div class="fav-card" data-idx="' + idx + '">' +
          '<button type="button" class="fav-card-main" data-jump="' + idx + '">' +
            '<div class="fav-card-top">' +
              '<span class="region-tag ' + fav.region + '">' + escapeHtml(rg ? rg.name : fav.region) + '</span>' +
              '<span class="fav-card-name">' + escapeHtml(fav.name) + '</span>' +
            '</div>' +
            '<div class="fav-card-sub">' + escapeHtml(sum.label) + ' · ' + escapeHtml(sum.source) + '</div>' +
          '</button>' +
          '<div class="fav-card-right">' +
            '<span class="fav-live-pill ' + sum.phase + '" style="color:' + col + ';">' + escapeHtml(sum.timeTxt) + '</span>' +
            '<button type="button" class="fav-del-btn" data-del="' + idx + '" aria-label="즐겨찾기 삭제">✕</button>' +
          '</div>' +
        '</div>'
      );
    }).join("");

    bindUndo();

    listEl.querySelectorAll("[data-jump]").forEach(btn => {
      btn.addEventListener("click", () => {
        const fav = store.favorites[Number(btn.dataset.jump)];
        if (!fav) return;
        close();
        if (onOpenFavorite) onOpenFavorite(fav);
      });
    });

    listEl.querySelectorAll("[data-del]").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const fav = store.favorites[Number(btn.dataset.del)];
        if (!fav) return;
        lastDeletedFav = { ...fav };
        clearTimeout(undoTimer);
        undoTimer = setTimeout(() => {
          lastDeletedFav = null;
          render();
        }, 6000);
        store.toggleFavorite(fav);
        showToast("즐겨찾기에서 삭제했어요 (실행 취소 가능)");
        render();
      });
    });
  }

  if (btnOpen) btnOpen.addEventListener("click", open);
  if (btnClose) btnClose.addEventListener("click", close);
  drawer.addEventListener("click", (e) => {
    if (e.target === drawer) close();
  });

  if (btnRefresh) {
    btnRefresh.addEventListener("click", () => {
      let triggered = 0;
      for (const f of store.favorites) {
        if (f.region === "seoul" && triggered < 4) {
          fetchSeoulLive(f.id, { force: true });
          triggered++;
        }
      }
      if (store.favorites.some(f => f.region === "ulsan")) {
        pollUlsanLive({ force: true });
        triggered++;
      }
      showToast(triggered ? "즐겨찾기 신호를 새로 불러오는 중…" : "안양 신호는 실시간 자동 동기화 중이에요");
    });
  }

  store.on("favorites", () => render());
  store.on("seoul:updated", () => render());
  store.on("ulsan:updated", () => render());
  store.on("anyang:changed", () => render());
  updateBadge();

  return { open, close, tick: render };
}
