import { LS_KEYS, REGIONS } from "./config.js";
import {
  getManualStateForCw,
  loadHiddenSet,
  preloadAllLearnedSeoul,
  resetAllHidden,
  startFirebaseSync,
} from "./api/firebase.js";
import {
  fetchSeoulLive,
  loadAnyangData,
  loadSeoulMapOnce,
  loadUlsanMapOnce,
  pollUlsanLive,
} from "./api/relay.js";
import {
  getMapCenter,
  initKakaoMap,
  panToLocation,
  setMapType,
  toggleGps,
  zoomIn,
  zoomOut,
} from "./map/kakao-map.js";
import {
  setRendererCallbacks,
  startTickLoop,
  syncViewport,
} from "./map/renderer.js";
import { buildSearchIndex } from "./search-index.js";
import {
  distMeters,
  extractSeoulSignals,
  extractUlsanSignals,
  isUsableLearnedSnapshot,
} from "./signal-engine.js";
import { store } from "./state.js";
import { clearSignalAlert, evaluateSignalAlert } from "./ui/alerts.js";
import { initDrawUI } from "./ui/draw.js";
import { initFavoritesUI } from "./ui/favorites.js";
import { initSearchUI } from "./ui/search.js";
import { initSheetUI } from "./ui/sheet.js";

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("mapToast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

function rebuildSearchIndex() {
  store.searchIndex = buildSearchIndex({
    seoul: store.seoulMap,
    ulsan: store.ulsanMap,
    anyang: store.allCrosswalks,
  });
}

function updateModeButtons() {
  const bPed = document.getElementById("btnModePed");
  const bCar = document.getElementById("btnModeCar");
  const isPed = store.signalMode === "ped";
  bPed?.classList.toggle("active", isPed);
  bCar?.classList.toggle("active", !isPed);
  bPed?.setAttribute("aria-pressed", String(isPed));
  bCar?.setAttribute("aria-pressed", String(!isPed));
}

function updateContextDock() {
  const inAnyangPed = store.activeRegions.anyang && store.signalMode === "ped" && store.zoomLevel <= 5;
  const canAddNationwide = store.zoomLevel <= 4;
  const hiddenCount = loadHiddenSet().size;
  const btnInter = document.getElementById("btnInterFilter");
  const btnAdd = document.getElementById("btnOpenAdd");
  const btnReset = document.getElementById("btnResetHidden");

  if (btnInter) btnInter.hidden = !inAnyangPed;
  if (btnAdd) btnAdd.hidden = !canAddNationwide;
  if (btnReset) btnReset.hidden = !(inAnyangPed && hiddenCount > 0);
}

function syncBannerOffsetClass() {
  const anyVisible =
    document.getElementById("regionBanner")?.classList.contains("show") ||
    document.getElementById("alertBanner")?.classList.contains("show") ||
    document.getElementById("emptyFilterBanner")?.classList.contains("show");
  document.body.classList.toggle("has-banner", !!anyVisible);
}

function updateAlertBanner() {
  const banner = document.getElementById("alertBanner");
  const textEl = document.getElementById("alertBannerText");
  if (!banner || !textEl) return;
  if (!store.alertTarget) {
    banner.classList.remove("show");
    syncBannerOffsetClass();
    return;
  }
  textEl.textContent = "초록불 대기 중 · " + store.alertTarget.name;
  banner.classList.add("show");
  syncBannerOffsetClass();
}

function checkBackgroundAlert(now) {
  const a = store.alertTarget;
  if (!a) return;
  // If the same target is currently open in the sheet, sheet.js already evaluated it.
  if (store.selected && store.selected.region === a.region && String(store.selected.id) === String(a.id)) {
    return;
  }
  if (a.region === "anyang") {
    const cw = store.allCrosswalks.find(c => String(c.id) === String(a.id));
    if (!cw) return;
    const st = getManualStateForCw(cw, now);
    if (st.anchor && st.hasCycle) evaluateSignalAlert(st.phase, st.remaining, showToast);
  } else if (a.region === "seoul") {
    const ext = extractSeoulSignals(store.seoulLive[a.id], store.learnedMem["seoul:" + a.id], now);
    const sig = ext.signals.find(s => s.key === a.dirKey) || ext.signals[0];
    if (sig) evaluateSignalAlert(sig.phase, sig.sec, showToast);
  } else if (a.region === "ulsan") {
    const ext = extractUlsanSignals(
      store.ulsanLive[a.id],
      store.ulsanPrevLive[a.id],
      store.ulsanFetchedAt,
      store.learnedMem["ulsan:" + a.id],
      now
    );
    const sig = ext.signals.find(s => s.key === a.dirKey) || ext.signals[0];
    if (sig) evaluateSignalAlert(sig.phase, sig.sec, showToast);
  }
}

function boot() {
  const mapEl = document.getElementById("map");
  let sheetUI = null;
  let drawUI = null;
  let favUI = null;

  async function ensureAllDatasetsForSearch() {
    await Promise.allSettled([loadAnyangData(), loadSeoulMapOnce(), loadUlsanMapOnce()]);
    rebuildSearchIndex();
  }

  async function openTarget({ region, id, lat, lng, focusDirKey = null, jump = false }) {
    if (region === "seoul") {
      preloadAllLearnedSeoul();
      await loadSeoulMapOnce();
    } else if (region === "ulsan") {
      await loadUlsanMapOnce();
      if (store.signalMode === "ped") {
        setMode("car", true);
      }
    } else if (region === "anyang") {
      await loadAnyangData();
      if (store.signalMode === "car") {
        setMode("ped", true);
      }
    }
    if (jump && Number.isFinite(lat) && Number.isFinite(lng)) {
      panToLocation(lat, lng, 3, { forSheet: true });
    }
    sheetUI.open({ region, id, focusDirKey });
  }

  function setMode(mode, silent = false) {
    if (mode !== "ped" && mode !== "car") return;
    store.signalMode = mode;
    updateModeButtons();
    updateContextDock();
    sheetUI.close();
    syncViewport();
    if (!silent) {
      if (mode === "ped" && store.activeRegions.ulsan && !store.activeRegions.seoul && !store.activeRegions.anyang) {
        showToast("울산은 차량 신호만 제공돼요");
      } else if (mode === "car" && store.activeRegions.anyang && !store.activeRegions.seoul && !store.activeRegions.ulsan) {
        showToast("안양 평촌은 보행 신호만 제공돼요");
      }
    }
  }

  // Initialize UI controllers
  sheetUI = initSheetUI({
    onStartMove: (id) => drawUI.startDrawMode("move", id),
    onSelectionChanged: () => syncViewport({ fromTick: true }),
    showToast,
  });

  drawUI = initDrawUI({
    onCloseSheet: () => sheetUI.close(),
    onFinished: (cwId, opts = {}) => {
      if (opts.signalType === "car" && store.signalMode !== "car") {
        setMode("car", true);
      } else if (opts.signalType === "ped" && store.signalMode !== "ped") {
        setMode("ped", true);
      }
      syncViewport();
      sheetUI.open({ region: "anyang", id: cwId, startMeasure: !!opts.openMeasure });
    },
    showToast,
  });

  favUI = initFavoritesUI({
    onOpenFavorite: (fav) => openTarget({ ...fav, jump: true }),
    showToast,
  });

  const searchUI = initSearchUI({
    onSelectLocation: (item) => openTarget({ ...item, jump: true }),
    onEnsureDatasets: ensureAllDatasetsForSearch,
  });

  // Region mismatch banner callback
  const regionBanner = document.getElementById("regionBanner");
  const regionBannerText = document.getElementById("regionBannerText");
  const regionBannerCta = document.getElementById("regionBannerCta");
  const emptyFilterBanner = document.getElementById("emptyFilterBanner");
  const emptyFilterText = document.getElementById("emptyFilterText");
  const emptyFilterCta = document.getElementById("emptyFilterCta");
  let pendingBannerMode = null;

  regionBannerCta?.addEventListener("click", () => {
    if (pendingBannerMode) setMode(pendingBannerMode, true);
  });

  function findNearestSignal(wantRegistered) {
    const center = store.gps.active && store.gps.lat != null
      ? { lat: store.gps.lat, lng: store.gps.lng }
      : getMapCenter();
    const now = Date.now();
    const isPed = store.signalMode === "ped";
    let best = null;
    let bestDist = Infinity;

    const consider = (region, id, lat, lng, isReg) => {
      if (wantRegistered ? !isReg : isReg) return;
      const d = distMeters(center.lat, center.lng, lat, lng);
      if (d < bestDist) {
        bestDist = d;
        best = { region, id, lat, lng };
      }
    };

    for (const cw of store.allCrosswalks) {
      if (!cw.lat || !cw.lon || (cw.hasSignal === false && !cw.custom)) continue;
      const cwMode = cw.signalType === "car" ? "car" : "ped";
      if (cwMode !== store.signalMode) continue;
      const st = getManualStateForCw(cw, now);
      consider("anyang", cw.id, cw.lat, cw.lon, !!st.anchor);
    }

    for (const ix of store.seoulMap) {
      const ext = extractSeoulSignals(store.seoulLive[ix.id], store.learnedMem["seoul:" + ix.id], now);
      const isReg = ext.hasData || isUsableLearnedSnapshot(store.learnedMem["seoul:" + ix.id], now);
      consider("seoul", ix.id, ix.lat, ix.lng, isReg);
    }

    if (!isPed) {
      for (const ix of store.ulsanMap) {
        const isReg = !!store.ulsanLive[ix.crsrdId];
        consider("ulsan", ix.crsrdId, ix.lat, ix.lng, isReg);
      }
    }
    return best;
  }

  emptyFilterCta?.addEventListener("click", async () => {
    await ensureAllDatasetsForSearch();
    const wantReg = store.filterStatus === "registered";
    const target = findNearestSignal(wantReg);
    if (!target) {
      showToast("아직 조건에 맞는 신호등이 없어요");
      return;
    }
    openTarget({ ...target, jump: true });
  });

  setRendererCallbacks({
    onSelect: (sel) => openTarget(sel),
    onRegionBanner: (info) => {
      if (!regionBanner) return;
      if (!info) {
        regionBanner.classList.remove("show");
        pendingBannerMode = null;
        syncBannerOffsetClass();
        return;
      }
      pendingBannerMode = info.targetMode;
      regionBannerText.textContent = info.text;
      regionBannerCta.textContent = info.cta;
      regionBanner.classList.add("show");
      syncBannerOffsetClass();
    },
    onEmptyFilter: (status) => {
      if (!emptyFilterBanner) return;
      if (!status) {
        emptyFilterBanner.classList.remove("show");
        syncBannerOffsetClass();
        return;
      }
      emptyFilterText.textContent =
        status === "registered"
          ? "이 화면에 등록된 신호등이 없어요"
          : "이 화면에 미등록 신호등이 없어요";
      emptyFilterCta.textContent =
        status === "registered" ? "가까운 등록 신호 보기" : "가까운 미등록 신호 보기";
      emptyFilterBanner.classList.add("show");
      syncBannerOffsetClass();
    },
  });

  // Initialize Kakao Map
  const { deepLinkTarget } = initKakaoMap(mapEl, {
    onIdle: () => {
      syncViewport();
      updateContextDock();
    },
    onMapClick: (mouseEvent) => {
      searchUI.close?.();
      if (drawUI.handleMapClick(mouseEvent.latLng)) return;
      if (store.selected) sheetUI.close();
    },
  });

  updateModeButtons();

  // Bind Top Mode Switch
  document.getElementById("btnModePed")?.addEventListener("click", () => setMode("ped"));
  document.getElementById("btnModeCar")?.addEventListener("click", () => setMode("car"));

  // Bind Right Map Controls (Independent of mode switch!)
  const btnLayer = document.getElementById("btnMapLayer");
  const layerLabel = document.getElementById("mapLayerLabel");
  btnLayer?.addEventListener("click", () => {
    const next = store.mapType === "ROADMAP" ? "HYBRID" : "ROADMAP";
    setMapType(next);
    btnLayer.classList.toggle("hybrid", next === "HYBRID");
    if (layerLabel) layerLabel.textContent = next === "HYBRID" ? "지도" : "위성";
  });

  document.getElementById("btnZoomIn")?.addEventListener("click", zoomIn);
  document.getElementById("btnZoomOut")?.addEventListener("click", zoomOut);
  document.getElementById("btnGps")?.addEventListener("click", () => toggleGps(showToast));

  // Bind Bottom Dock Controls (전체 / 등록 / 미등록)
  document.querySelectorAll("[data-reg-filter]").forEach(btn => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.regFilter || "all";
      store.filterStatus = next;
      store.onlyCalibrated = next === "registered";
      document.querySelectorAll("[data-reg-filter]").forEach(b => {
        const active = b.dataset.regFilter === next;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      syncViewport();
      const msg =
        next === "registered"
          ? "등록된 신호등만 보여드려요"
          : next === "unregistered"
            ? "미등록 신호등만 보여드려요"
            : "전체 신호등을 보여드려요";
      showToast(msg);
    });
  });

  document.getElementById("btnOpenAdd")?.addEventListener("click", () => drawUI.startDrawMode("add"));
  document.getElementById("btnResetHidden")?.addEventListener("click", () => {
    resetAllHidden();
    updateContextDock();
    syncViewport();
    showToast("숨긴 신호등을 모두 다시 꺼냈어요");
  });

  document.getElementById("alertBannerCancel")?.addEventListener("click", () => {
    clearSignalAlert();
    showToast("신호 알림을 껐어요");
  });

  // Store Reactive Wiring
  store.on("datasets:updated", () => {
    rebuildSearchIndex();
    syncViewport({ fromTick: true });
    updateContextDock();
  });
  store.on("anyang:changed", () => {
    syncViewport({ fromTick: true });
    updateContextDock();
  });
  let lastSeoulErrToastAt = 0;
  store.on("seoul:updated", () => syncViewport({ fromTick: true }));
  store.on("seoul:error", ({ status } = {}) => {
    const now = Date.now();
    if (now - lastSeoulErrToastAt < 15000) return;
    lastSeoulErrToastAt = now;
    if (status === 429) {
      showToast("서울 실시간 API 호출 한도에 도달해 저장된 학습 신호만 표시돼요");
    }
  });
  store.on("ulsan:updated", () => syncViewport({ fromTick: true }));
  store.on("regions:changed", updateContextDock);
  store.on("mode:changed", ({ autoReason }) => {
    updateModeButtons();
    updateContextDock();
    if (autoReason === "ulsan") showToast("울산 지역 진입 · 차량 신호로 자동 전환했어요");
  });
  store.on("draw:changed", (mode) => {
    document.body.classList.toggle("draw-open", !!mode);
  });
  store.on("alert:changed", updateAlertBanner);

  store.on("fb:status", (ok) => {
    const dot = document.getElementById("liveDot");
    if (!dot) return;
    dot.classList.toggle("ok", ok);
    dot.title = ok ? "실시간 동기화 연결됨 (모든 기기 공유)" : "동기화 재연결 중";
  });

  store.on("gps:changed", (gps) => {
    const btn = document.getElementById("btnGps");
    if (!btn) return;
    btn.classList.toggle("active", gps.active);
    btn.classList.toggle("following", gps.active && gps.follow);
  });

  // Intro / Help Modal (first visit once, reopenable by tapping brand)
  const introModal = document.getElementById("introModal");
  const closeIntro = () => {
    try { localStorage.setItem(LS_KEYS.introSeen, "1"); } catch {}
    introModal?.classList.remove("open");
  };
  document.getElementById("closeIntro")?.addEventListener("click", closeIntro);
  introModal?.addEventListener("click", (e) => { if (e.target === introModal) closeIntro(); });
  document.getElementById("brandBtn")?.addEventListener("click", () => introModal?.classList.add("open"));

  document.querySelectorAll("[data-jump-region]").forEach(btn => {
    btn.addEventListener("click", () => {
      const rg = REGIONS[btn.dataset.jumpRegion];
      if (!rg) return;
      closeIntro();
      panToLocation(rg.center.lat, rg.center.lng, rg.lv);
    });
  });

  const seenIntro = (() => {
    try { return localStorage.getItem(LS_KEYS.introSeen) === "1"; } catch { return false; }
  })();
  if (!seenIntro && !deepLinkTarget) {
    introModal?.classList.add("open");
  }

  // Visibility resume: refresh active live sources immediately
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (store.activeRegions.ulsan) pollUlsanLive();
    if (store.selected && store.selected.region === "seoul") {
      fetchSeoulLive(store.selected.id, { force: false });
    }
  });

  // Initial Data Bootstrap
  loadAnyangData()
    .then(() => {
      startFirebaseSync();
      syncViewport();
      updateContextDock();
    })
    .catch(() => showToast("횡단보도 데이터를 불러오지 못했어요"));

  // Preload Seoul & Ulsan static catalogs shortly after first paint so nationwide search works instantly
  setTimeout(() => {
    ensureAllDatasetsForSearch();
  }, 450);

  // Open deep-linked signal if URL had ?region=...&id=...
  if (deepLinkTarget) {
    setTimeout(() => openTarget(deepLinkTarget), 350);
  }

  // Single Unified 1-Second Heartbeat for Map + Sheet + Favorites + Background Alerts
  startTickLoop((now) => {
    sheetUI.tick(now);
    favUI.tick(now);
    checkBackgroundAlert(now);
  });

  // Trigger initial viewport sync
  setTimeout(() => {
    syncViewport();
    updateContextDock();
  }, 180);
}

if (window.kakao && window.kakao.maps) {
  kakao.maps.load(boot);
} else {
  const mapEl = document.getElementById("map");
  if (mapEl) {
    mapEl.innerHTML =
      '<div style="padding:48px 20px;color:#94a3b8;font-size:14px;text-align:center;background:#0a0e13;height:100%;display:flex;align-items:center;justify-content:center;">카카오맵 SDK를 불러오지 못했어요. 네트워크 연결 또는 도메인 설정을 확인해 주세요.</div>';
  }
}
