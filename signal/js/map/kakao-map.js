import { DEFAULT_VIEW } from "../config.js";
import { store } from "../state.js";

let map = null;
let gpsDotOverlay = null;
let gpsCircle = null;
let watchId = null;

export function getMap() {
  return map;
}

export function initKakaoMap(container, { onIdle, onMapClick }) {
  const qp = new URLSearchParams(window.location.search);
  const qLat = parseFloat(qp.get("lat"));
  const qLng = parseFloat(qp.get("lng"));
  const qLv = parseInt(qp.get("lv"), 10);
  const qMode = qp.get("mode");
  const qRegion = qp.get("region");
  const qId = qp.get("id");

  if (qMode === "car" || qMode === "ped") {
    store.signalMode = qMode;
  }

  let initLat = DEFAULT_VIEW.lat;
  let initLng = DEFAULT_VIEW.lng;
  let initLv = DEFAULT_VIEW.lv;

  if (Number.isFinite(qLat) && Number.isFinite(qLng)) {
    initLat = qLat;
    initLng = qLng;
    if (Number.isFinite(qLv) && qLv >= 1 && qLv <= 14) initLv = qLv;
  } else {
    const last = store.loadLastView();
    if (last && Number.isFinite(last.lat) && Number.isFinite(last.lng)) {
      initLat = last.lat;
      initLng = last.lng;
      if (Number.isFinite(last.lv) && last.lv >= 1 && last.lv <= 14) initLv = last.lv;
    }
  }

  map = new kakao.maps.Map(container, {
    center: new kakao.maps.LatLng(initLat, initLng),
    level: initLv,
  });

  store.zoomLevel = initLv;

  let firstTilesLoaded = false;
  kakao.maps.event.addListener(map, "tilesloaded", () => {
    if (firstTilesLoaded) return;
    firstTilesLoaded = true;
    const c = map.getCenter();
    const lv = map.getLevel();
    store.zoomLevel = lv;
    if (onIdle) onIdle();
  });

  kakao.maps.event.addListener(map, "idle", () => {
    const c = map.getCenter();
    const lv = map.getLevel();
    store.zoomLevel = lv;
    store.saveLastView(c.getLat(), c.getLng(), lv);
    if (onIdle) onIdle();
  });

  kakao.maps.event.addListener(map, "dragstart", () => {
    if (store.gps.follow) {
      store.gps.follow = false;
      store.emit("gps:changed", store.gps);
    }
  });

  kakao.maps.event.addListener(map, "click", (mouseEvent) => {
    if (onMapClick) onMapClick(mouseEvent);
  });

  const deepLinkTarget = (qRegion && qId) ? { region: qRegion, id: String(qId) } : null;
  return { map, deepLinkTarget };
}

export function panToLocation(lat, lng, lv = null, { forSheet = false } = {}) {
  if (!map) return;
  let targetLat = lat;
  const ll = new kakao.maps.LatLng(lat, lng);
  if (lv != null && map.getLevel() !== lv) {
    map.setLevel(lv);
    map.setCenter(ll);
  } else {
    map.panTo(ll);
  }

  // On mobile viewports, shift center slightly south so the selected signal sits cleanly above the bottom sheet
  if (forSheet && window.innerWidth < 768) {
    const proj = map.getProjection();
    if (proj) {
      const pt = proj.containerPointFromCoords(new kakao.maps.LatLng(targetLat, lng));
      if (pt) {
        const offsetY = Math.round(window.innerHeight * 0.22);
        const shifted = proj.coordsFromContainerPoint(new kakao.maps.Point(pt.x, pt.y + offsetY));
        if (shifted) map.panTo(shifted);
      }
    }
  }
}

export function setMapType(type) {
  if (!map) return;
  store.mapType = type === "HYBRID" ? "HYBRID" : "ROADMAP";
  map.setMapTypeId(
    store.mapType === "HYBRID"
      ? kakao.maps.MapTypeId.HYBRID
      : kakao.maps.MapTypeId.ROADMAP
  );
  store.emit("mapType:changed", store.mapType);
}

export function zoomIn() {
  if (!map) return;
  map.setLevel(Math.max(1, map.getLevel() - 1), { animate: true });
}

export function zoomOut() {
  if (!map) return;
  map.setLevel(Math.min(13, map.getLevel() + 1), { animate: true });
}

export function getMapCenter() {
  if (!map) return { lat: DEFAULT_VIEW.lat, lng: DEFAULT_VIEW.lng };
  const c = map.getCenter();
  return { lat: c.getLat(), lng: c.getLng() };
}

export function buildShareUrl(selected = store.selected) {
  const url = new URL(window.location.href);
  url.search = "";
  let lat = DEFAULT_VIEW.lat;
  let lng = DEFAULT_VIEW.lng;
  let lv = map ? map.getLevel() : 3;

  if (selected && Number.isFinite(selected.lat) && Number.isFinite(selected.lng)) {
    lat = selected.lat;
    lng = selected.lng;
    lv = Math.min(lv, 3);
    url.searchParams.set("region", selected.region);
    url.searchParams.set("id", String(selected.id));
  } else if (map) {
    const c = map.getCenter();
    lat = c.getLat();
    lng = c.getLng();
  }

  url.searchParams.set("lat", lat.toFixed(6));
  url.searchParams.set("lng", lng.toFixed(6));
  url.searchParams.set("lv", String(lv));
  url.searchParams.set("mode", store.signalMode);
  return url.toString();
}

function updateGpsMarker(lat, lng, accuracy) {
  if (!map) return;
  const ll = new kakao.maps.LatLng(lat, lng);
  if (!gpsDotOverlay) {
    const dot = document.createElement("div");
    dot.className = "gps-dot";
    gpsDotOverlay = new kakao.maps.CustomOverlay({
      position: ll,
      content: dot,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 28,
    });
    gpsDotOverlay.setMap(map);
  } else {
    gpsDotOverlay.setPosition(ll);
    if (!gpsDotOverlay.getMap()) gpsDotOverlay.setMap(map);
  }

  const radius = Math.max(12, Math.min(120, Math.round(accuracy || 25)));
  if (!gpsCircle) {
    gpsCircle = new kakao.maps.Circle({
      center: ll,
      radius,
      strokeWeight: 1,
      strokeColor: "#3b82f6",
      strokeOpacity: 0.45,
      fillColor: "#3b82f6",
      fillOpacity: 0.12,
      zIndex: 1,
    });
    gpsCircle.setMap(map);
  } else {
    gpsCircle.setPosition(ll);
    gpsCircle.setRadius(radius);
    if (!gpsCircle.getMap()) gpsCircle.setMap(map);
  }
}

export function stopGpsWatch() {
  if (watchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
  store.gps.active = false;
  store.gps.follow = false;
  if (gpsDotOverlay) gpsDotOverlay.setMap(null);
  if (gpsCircle) gpsCircle.setMap(null);
  store.emit("gps:changed", store.gps);
}

/**
 * 2-stage GPS toggle:
 * - Off -> Locate + Follow
 * - Active & not following (after map drag) -> Re-center + Follow
 * - Active & following -> Turn off GPS watch cleanly
 */
export function toggleGps(showToast) {
  if (!navigator.geolocation || !map) {
    showToast("이 기기에서 위치(GPS)를 지원하지 않아요");
    return;
  }

  if (store.gps.active && store.gps.follow) {
    stopGpsWatch();
    showToast("내 위치 추적을 껐어요");
    return;
  }

  if (store.gps.active && !store.gps.follow && store.gps.lat != null) {
    store.gps.follow = true;
    panToLocation(store.gps.lat, store.gps.lng, Math.min(map.getLevel(), 3));
    store.emit("gps:changed", store.gps);
    showToast("내 위치 추적 재개");
    return;
  }

  showToast("내 위치 확인 중…");
  store.gps.follow = true;
  store.emit("gps:changed", store.gps);

  const onPos = (pos) => {
    const lat = pos.coords.latitude;
    const lng = pos.coords.longitude;
    const acc = pos.coords.accuracy;
    const firstFix = !store.gps.active;
    store.gps = { active: true, follow: store.gps.follow, lat, lng, accuracy: acc };
    updateGpsMarker(lat, lng, acc);
    if (firstFix) {
      panToLocation(lat, lng, 3);
      showToast("내 위치로 이동했어요 · 도보 가이드 활성화");
    } else if (store.gps.follow) {
      map.panTo(new kakao.maps.LatLng(lat, lng));
    }
    store.emit("gps:changed", store.gps);
  };

  const onErr = () => {
    stopGpsWatch();
    showToast("위치 권한을 허용해 주세요");
  };

  navigator.geolocation.getCurrentPosition(onPos, onErr, {
    enableHighAccuracy: true,
    timeout: 8000,
    maximumAge: 5000,
  });

  if (watchId == null) {
    watchId = navigator.geolocation.watchPosition(onPos, () => {}, {
      enableHighAccuracy: true,
      maximumAge: 4000,
      timeout: 12000,
    });
  }
}
