import { addCustomCrosswalk, setCwGeometry } from "../api/firebase.js";
import { getMap, setMapType } from "../map/kakao-map.js";
import { store } from "../state.js";

let firstPt = null;
let tmpOverlays = [];
let pendingDrawn = null;
let addSignalType = "ped"; // "ped" | "car"

function clearTmp() {
  for (const ov of tmpOverlays) ov.setMap(null);
  tmpOverlays = [];
}

function getCenterPoint(map) {
  const c = map.getCenter();
  return { lat: c.getLat(), lng: c.getLng() };
}

export function initDrawUI({ onCloseSheet, onFinished, showToast }) {
  const crosshair = document.getElementById("crosshairPin");
  const pickerCard = document.getElementById("pickerCard");
  const stepBadge = document.getElementById("pkStepBadge");
  const msgEl = document.getElementById("drawMsg");
  const subEl = document.getElementById("pkSub");
  const typeRow = document.getElementById("pkTypeRow");
  const skyBtn = document.getElementById("pkSkyBtn");
  const backBtn = document.getElementById("pkBackBtn");
  const cancelBtn = document.getElementById("drawCancel");
  const confirmBtn = document.getElementById("pkConfirmBtn");
  const skipSecondBtn = document.getElementById("pkSkipSecond");

  const addModal = document.getElementById("addModal");
  const summaryEl = document.getElementById("drawnSummary");
  const nameInput = document.getElementById("newName");
  const cancelAddBtn = document.getElementById("cancelAdd");
  const saveAddOnlyBtn = document.getElementById("saveAddOnly");
  const saveAddBtn = document.getElementById("saveAdd");

  function syncSkyBtn() {
    if (!skyBtn) return;
    const isHybrid = store.mapType === "HYBRID";
    skyBtn.textContent = isHybrid ? "일반지도로 보기" : "위성으로 보기";
    skyBtn.classList.toggle("active", isHybrid);
  }

  function syncPickerUI() {
    const isMove = store.drawMode === "move";
    const isCar = !isMove && addSignalType === "car";
    if (typeRow) typeRow.hidden = isMove || !!firstPt;
    if (backBtn) backBtn.hidden = !firstPt;

    typeRow?.querySelectorAll("[data-pk-type]").forEach(b => {
      b.classList.toggle("active", b.dataset.pkType === addSignalType);
    });

    if (isMove) {
      if (!firstPt) {
        stepBadge.textContent = "1 / 2단계";
        msgEl.textContent = "횡단보도 한쪽 끝에 맞춰 주세요";
        subEl.textContent = "지도를 움직여 노란 점을 횡단보도 시작 끝에 맞추고 누르세요";
        confirmBtn.textContent = "여기부터 시작!";
        skipSecondBtn.hidden = true;
      } else {
        stepBadge.textContent = "2 / 2단계";
        msgEl.textContent = "길 건너편 끝으로 조금 움직여 주세요";
        subEl.textContent = "반대쪽 끝에 맞추면 위치 이동이 완료돼요";
        confirmBtn.textContent = "여기까지 이동 끝!";
        skipSecondBtn.hidden = true;
      }
      return;
    }

    if (isCar) {
      stepBadge.textContent = "위치 맞추기";
      msgEl.textContent = "자동차 신호등 자리에 맞춰 주세요";
      subEl.textContent = "지도를 움직여 노란 점을 교차로 가운데에 맞추고 누르세요";
      confirmBtn.textContent = "여기에 자동차 신호 놓기";
      skipSecondBtn.hidden = true;
      return;
    }

    // Pedestrian crosswalk
    if (!firstPt) {
      stepBadge.textContent = "1 / 2단계";
      msgEl.textContent = "횡단보도 한쪽 끝에 맞춰 주세요";
      subEl.textContent = "위성사진을 켜면 흰 줄무늬가 더 잘 보여요!";
      confirmBtn.textContent = "여기에 횡단보도 놓기";
      skipSecondBtn.hidden = true;
    } else {
      stepBadge.textContent = "2 / 2단계";
      msgEl.textContent = "건너편 끝으로 지도를 조금 움직여 주세요";
      subEl.textContent = "어려우면 아래 [점 1개로 바로 끝내기]를 눌러도 돼요!";
      confirmBtn.textContent = "건너편 끝 완성!";
      skipSecondBtn.hidden = false;
    }
  }

  function stopDrawMode() {
    store.drawMode = null;
    store.moveTargetId = null;
    firstPt = null;
    clearTmp();
    crosshair?.classList.remove("show");
    pickerCard?.classList.remove("show");
    store.emit("draw:changed", null);
  }

  function startDrawMode(kind, targetId = null) {
    if (onCloseSheet) onCloseSheet();
    store.drawMode = kind;
    store.moveTargetId = targetId;
    addSignalType = kind === "add" && store.signalMode === "car" ? "car" : "ped";
    firstPt = null;
    clearTmp();

    const map = getMap();
    if (map && map.getLevel() > 2) {
      map.setLevel(2);
    }

    syncSkyBtn();
    syncPickerUI();
    crosshair?.classList.add("show");
    pickerCard?.classList.add("show");
    store.emit("draw:changed", kind);
  }

  function placeAnchorDot(map, pt) {
    const dotEl = document.createElement("div");
    dotEl.className = "draw-dot";
    const dotOv = new kakao.maps.CustomOverlay({
      position: new kakao.maps.LatLng(pt.lat, pt.lng),
      content: dotEl,
      xAnchor: 0.5,
      yAnchor: 0.5,
      zIndex: 35,
    });
    dotOv.setMap(map);
    tmpOverlays.push(dotOv);
  }

  function renderQuickNameChips(items) {
    const box = document.getElementById("quickNameChips");
    if (!box) return;
    box.innerHTML = items.map(it =>
      '<button type="button" class="qname-chip" data-qname="' + String(it.value).replace(/"/g, "&quot;") + '">' +
        it.label +
      '</button>'
    ).join("");
    box.querySelectorAll("[data-qname]").forEach(chip => {
      chip.addEventListener("click", () => {
        nameInput.value = chip.dataset.qname || "";
        nameInput.focus();
      });
    });
  }

  function suggestAddressNames(drawn) {
    const isCar = drawn.signalType === "car";
    const suffix = isCar ? " 신호등" : " 횡단보도";
    const fallback = isCar
      ? [
          { label: "사거리", value: "사거리 자동차 신호" },
          { label: "교차로", value: "교차로 직진 신호" },
          { label: "역 앞", value: "역 앞 신호등" },
        ]
      : [
          { label: "학교 앞", value: "학교 앞 횡단보도" },
          { label: "역 출구 앞", value: "역 출구 앞 횡단보도" },
          { label: "아파트 앞", value: "아파트 정문 앞 횡단보도" },
          { label: "사거리", value: "사거리 횡단보도" },
        ];
    renderQuickNameChips(fallback);

    try {
      const Geocoder = window.kakao?.maps?.services?.Geocoder;
      if (!Geocoder) return;
      const geocoder = new Geocoder();
      geocoder.coord2Address(drawn.lng, drawn.lat, (result, status) => {
        if (status !== window.kakao.maps.services.Status.OK || !result || !result[0]) return;
        const r = result[0];
        const roadName = r.road_address?.road_name || "";
        const bldg = r.road_address?.building_name || "";
        const dong = r.address?.region_3depth_name || "";
        if (dong) drawn.resolvedDong = dong;

        const recs = [];
        const seen = new Set();
        const pushRec = (label, value) => {
          if (!value || seen.has(value)) return;
          seen.add(value);
          recs.push({ label, value });
        };

        if (bldg) pushRec(bldg + " 앞", bldg + " 앞" + suffix);
        if (roadName) pushRec(roadName + suffix, roadName + suffix);
        if (dong && roadName) pushRec(dong + " · " + roadName, dong + " " + roadName + suffix);
        if (dong) pushRec(dong + suffix, dong + suffix);

        if (recs.length) {
          renderQuickNameChips(recs.slice(0, 4));
          if (!nameInput.value.trim()) {
            nameInput.placeholder = "예: " + recs[0].value;
          }
        }
      });
    } catch {}
  }

  function openNameModal(drawn) {
    pendingDrawn = drawn;
    const isCar = drawn.signalType === "car";
    summaryEl.textContent = isCar
      ? "자동차 신호 위치 선택 완료!"
      : drawn.lengthNum
        ? "횡단보도 선택 완료! (길이 약 " + drawn.lengthNum + "m)"
        : "횡단보도 위치 선택 완료!";
    nameInput.value = "";
    nameInput.placeholder = isCar ? "예: 강남대로 자동차 신호" : "주소 기반 추천 이름 불러오는 중…";
    suggestAddressNames(drawn);
    addModal.classList.add("open");
    setTimeout(() => nameInput.focus(), 80);
  }

  function commitCenterPoint(forceSinglePoint = false) {
    if (!store.drawMode) return;
    const map = getMap();
    if (!map) return;

    const pt = getCenterPoint(map);
    const isMove = store.drawMode === "move";
    const isCar = !isMove && addSignalType === "car";

    if (isCar) {
      placeAnchorDot(map, pt);
      openNameModal({
        lat: pt.lat,
        lng: pt.lng,
        p1: null,
        p2: null,
        lengthNum: 0,
        angle: 0,
        signalType: "car",
      });
      return;
    }

    if (forceSinglePoint && firstPt) {
      // Create a neat 12m horizontal default crosswalk centered at firstPt
      const dLng = 6 / (111320 * Math.cos(firstPt.lat * Math.PI / 180));
      openNameModal({
        lat: firstPt.lat,
        lng: firstPt.lng,
        p1: { lat: firstPt.lat, lng: firstPt.lng - dLng },
        p2: { lat: firstPt.lat, lng: firstPt.lng + dLng },
        lengthNum: 12,
        angle: 0,
        signalType: "ped",
      });
      return;
    }

    if (!firstPt) {
      firstPt = pt;
      placeAnchorDot(map, pt);
      syncPickerUI();
      showToast("시작점 표시 완료! 지도를 살짝 움직여 건너편 끝을 맞춰 주세요");
      return;
    }

    // Second point confirmed
    const p1 = firstPt;
    const p2 = pt;
    const cLat = (p1.lat + p2.lat) / 2;
    const cLng = (p1.lng + p2.lng) / 2;
    const cosLatM = 111320 * Math.cos(cLat * Math.PI / 180);
    const dx = (p2.lng - p1.lng) * cosLatM;
    const dy = -(p2.lat - p1.lat) * 111320;
    const rawDist = Math.hypot(dx, dy);
    if (rawDist < 3) {
      showToast("시작점과 거리가 너무 가까워요 (3m 이상 이동해 주세요)");
      return;
    }

    placeAnchorDot(map, p2);
    const line = new kakao.maps.Polyline({
      path: [
        new kakao.maps.LatLng(p1.lat, p1.lng),
        new kakao.maps.LatLng(p2.lat, p2.lng),
      ],
      strokeWeight: 7,
      strokeColor: "#fee500",
      strokeOpacity: 0.95,
      strokeStyle: "shortdash",
      zIndex: 30,
    });
    line.setMap(map);
    tmpOverlays.push(line);

    if (isMove && store.moveTargetId) {
      const movedId = store.moveTargetId;
      setCwGeometry(movedId, p1, p2);
      stopDrawMode();
      showToast("신호등 위치를 옮겼어요!");
      if (onFinished) onFinished(movedId, { openMeasure: false });
      return;
    }

    const len = rawDist;
    const ang = ((Math.atan2(dy, dx) * 180) / Math.PI + 180) % 180;
    openNameModal({
      lat: cLat,
      lng: cLng,
      p1,
      p2,
      lengthNum: Number(len.toFixed(1)),
      angle: Number(ang.toFixed(1)),
      signalType: "ped",
    });
  }

  function savePending(openMeasureAfter) {
    if (!pendingDrawn) return;
    const g = pendingDrawn;
    const isCar = g.signalType === "car";
    const name = nameInput.value.trim();
    if (!name) {
      showToast("장소 이름을 먼저 입력해 주세요");
      nameInput.focus();
      return;
    }
    const cw = {
      id: "custom_" + Date.now(),
      name,
      dong: (g.resolvedDong ? g.resolvedDong + " · " : "") + (isCar ? "직접 등록 · 차량" : "직접 등록 · 보행"),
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
      red: null,
      green: null,
      custom: true,
    };
    addCustomCrosswalk(cw);
    pendingDrawn = null;
    nameInput.value = "";
    addModal.classList.remove("open");
    stopDrawMode();
    showToast(openMeasureAfter ? "등록 완료! 이제 신호 시간을 재 볼까요?" : "새 신호등을 등록했어요!");
    if (onFinished) onFinished(cw.id, { openMeasure: openMeasureAfter, signalType: cw.signalType });
  }

  // Event wiring
  typeRow?.querySelectorAll("[data-pk-type]").forEach(btn => {
    btn.addEventListener("click", () => {
      addSignalType = btn.dataset.pkType === "car" ? "car" : "ped";
      syncPickerUI();
    });
  });

  skyBtn?.addEventListener("click", () => {
    setMapType(store.mapType === "ROADMAP" ? "HYBRID" : "ROADMAP");
    syncSkyBtn();
  });

  store.on("mapType:changed", syncSkyBtn);

  confirmBtn?.addEventListener("click", () => commitCenterPoint(false));
  skipSecondBtn?.addEventListener("click", () => commitCenterPoint(true));
  backBtn?.addEventListener("click", () => {
    if (!firstPt) return;
    firstPt = null;
    clearTmp();
    syncPickerUI();
    showToast("1단계로 돌아갔어요");
  });

  cancelBtn?.addEventListener("click", () => {
    stopDrawMode();
    showToast("취소했어요");
  });

  cancelAddBtn?.addEventListener("click", () => {
    pendingDrawn = null;
    addModal.classList.remove("open");
    stopDrawMode();
  });

  saveAddOnlyBtn?.addEventListener("click", () => savePending(false));
  saveAddBtn?.addEventListener("click", () => savePending(true));

  document.querySelectorAll("[data-qname]").forEach(chip => {
    chip.addEventListener("click", () => {
      nameInput.value = chip.dataset.qname || "";
      nameInput.focus();
    });
  });

  // Map click during draw mode simply centers the tapped spot under the crosshair for convenience
  function handleMapClick(latLng) {
    if (!store.drawMode) return false;
    const map = getMap();
    if (map) map.panTo(latLng);
    return true;
  }

  return { startDrawMode, stopDrawMode, handleMapClick };
}
