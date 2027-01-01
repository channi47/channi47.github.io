import { addCustomCrosswalk, setCwGeometry } from "../api/firebase.js";
import { getMap } from "../map/kakao-map.js";
import { store } from "../state.js";

let drawPts = [];
let tmpOverlays = [];
let pendingDrawn = null;

function clearTmp() {
  for (const ov of tmpOverlays) ov.setMap(null);
  tmpOverlays = [];
}

export function initDrawUI({ onCloseSheet, onFinished, showToast }) {
  const banner = document.getElementById("drawBanner");
  const msgEl = document.getElementById("drawMsg");
  const cancelBtn = document.getElementById("drawCancel");
  const addModal = document.getElementById("addModal");
  const summaryEl = document.getElementById("drawnSummary");
  const nameInput = document.getElementById("newName");
  const redInput = document.getElementById("newRed");
  const greenInput = document.getElementById("newGreen");
  const cancelAddBtn = document.getElementById("cancelAdd");
  const saveAddBtn = document.getElementById("saveAdd");

  function stopDrawMode() {
    store.drawMode = null;
    store.moveTargetId = null;
    drawPts = [];
    clearTmp();
    banner.classList.remove("show");
    store.emit("draw:changed", null);
  }

  let addSignalType = "ped";

  function startDrawMode(kind, targetId = null) {
    if (onCloseSheet) onCloseSheet();
    store.drawMode = kind;
    store.moveTargetId = targetId;
    addSignalType = kind === "add" && store.signalMode === "car" ? "car" : "ped";
    drawPts = [];
    clearTmp();
    msgEl.textContent =
      kind === "move"
        ? "1) 옮길 횡단보도의 시작점(A)을 탭하세요"
        : addSignalType === "car"
          ? "차량 신호를 등록할 교차로 위치를 탭하세요"
          : "1) 새 횡단보도의 시작점(A)을 탭하세요";
    banner.classList.add("show");
    store.emit("draw:changed", kind);
  }

  function handleMapClick(latLng) {
    if (!store.drawMode) return false;
    const map = getMap();
    if (!map) return false;

    const pt = { lat: latLng.getLat(), lng: latLng.getLng() };
    drawPts.push(pt);

    const dotEl = document.createElement("div");
    dotEl.className = "draw-dot";
    const dotOv = new kakao.maps.CustomOverlay({
      position: latLng,
      content: dotEl,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 35,
    });
    dotOv.setMap(map);
    tmpOverlays.push(dotOv);

    // 1-point registration for custom vehicle signals
    if (store.drawMode === "add" && addSignalType === "car") {
      pendingDrawn = {
        lat: pt.lat,
        lng: pt.lng,
        p1: null,
        p2: null,
        lengthNum: 0,
        angle: 0,
        signalType: "car",
      };
      summaryEl.textContent = "차량 신호 위치 지정 완료 (" + pt.lat.toFixed(5) + ", " + pt.lng.toFixed(5) + ")";
      nameInput.placeholder = "교차로 이름 (예: 문래동사거리 직진)";
      addModal.classList.add("open");
      setTimeout(() => nameInput.focus(), 80);
      return true;
    }

    if (drawPts.length === 1) {
      msgEl.textContent = "2) 반대편 끝점(B)을 탭해 횡단보도를 완성하세요";
      return true;
    }

    const line = new kakao.maps.Polyline({
      path: [
        new kakao.maps.LatLng(drawPts[0].lat, drawPts[0].lng),
        new kakao.maps.LatLng(drawPts[1].lat, drawPts[1].lng),
      ],
      strokeWeight: 7,
      strokeColor: "#fee500",
      strokeOpacity: 0.95,
      strokeStyle: "shortdash",
      zIndex: 30,
    });
    line.setMap(map);
    tmpOverlays.push(line);

    if (store.drawMode === "move" && store.moveTargetId) {
      const movedId = store.moveTargetId;
      setCwGeometry(movedId, drawPts[0], drawPts[1]);
      stopDrawMode();
      showToast("횡단보도 위치와 방향을 새로 저장했어요");
      if (onFinished) onFinished(movedId);
      return true;
    }

    const p1 = drawPts[0], p2 = drawPts[1];
    const cLat = (p1.lat + p2.lat) / 2;
    const cLng = (p1.lng + p2.lng) / 2;
    const cosLatM = 111320 * Math.cos(cLat * Math.PI / 180);
    const dx = (p2.lng - p1.lng) * cosLatM;
    const dy = -(p2.lat - p1.lat) * 111320;
    const len = Math.max(4, Math.hypot(dx, dy));
    const ang = ((Math.atan2(dy, dx) * 180) / Math.PI + 180) % 180;
    pendingDrawn = {
      lat: cLat,
      lng: cLng,
      p1,
      p2,
      lengthNum: Number(len.toFixed(1)),
      angle: Number(ang.toFixed(1)),
      signalType: "ped",
    };
    summaryEl.textContent = "보행 횡단보도 · 길이 " + pendingDrawn.lengthNum + "m";
    nameInput.placeholder = "이름 (예: 평촌역 2번출구 앞)";
    addModal.classList.add("open");
    setTimeout(() => nameInput.focus(), 80);
    return true;
  }

  cancelBtn.addEventListener("click", () => {
    stopDrawMode();
    showToast("그리기를 취소했어요");
  });

  cancelAddBtn.addEventListener("click", () => {
    pendingDrawn = null;
    addModal.classList.remove("open");
    stopDrawMode();
  });

  saveAddBtn.addEventListener("click", () => {
    if (!pendingDrawn) return;
    const g = pendingDrawn;
    const isCar = g.signalType === "car";
    const name = nameInput.value.trim() || (isCar ? "직접 등록한 차량 신호" : "직접 추가한 횡단보도");
    const nr = Number(redInput.value);
    const ng = Number(greenInput.value);
    const cw = {
      id: "custom_" + Date.now(),
      name,
      dong: isCar ? "직접 등록 (차량)" : "직접 등록 (보행)",
      signalType: isCar ? "car" : "ped",
      hasSignal: true,
      isIntersection: true,
      angle: g.angle,
      lengthNum: g.lengthNum,
      p1: g.p1,
      p2: g.p2,
      lat: Number(g.lat.toFixed(6)),
      lon: Number(g.lng.toFixed(6)),
      dist: 0,
      length: isCar ? "" : g.lengthNum.toFixed(1) + "m",
      red: nr >= 10 && nr <= 300 ? nr : null,
      green: ng >= 5 && ng <= 180 ? ng : null,
      custom: true,
    };
    addCustomCrosswalk(cw);
    pendingDrawn = null;
    nameInput.value = "";
    redInput.value = "";
    greenInput.value = "";
    addModal.classList.remove("open");
    stopDrawMode();
    showToast(isCar ? "새 차량 신호를 등록했어요" : "새 횡단보도를 등록했어요");
    if (onFinished) onFinished(cw.id);
  });

  return { startDrawMode, stopDrawMode, handleMapClick };
}
