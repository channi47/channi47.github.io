import { store } from "../state.js";

let audioCtx = null;
let wakeLockSentinel = null;

function ensureAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch {
    return null;
  }
}

function playTone(freqs, durSec = 0.14) {
  const ctx = ensureAudio();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    freqs.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * (durSec + 0.04));
      gain.gain.setValueAtTime(0.001, now + idx * (durSec + 0.04));
      gain.gain.exponentialRampToValueAtTime(0.16, now + idx * (durSec + 0.04) + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * (durSec + 0.04) + durSec);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * (durSec + 0.04));
      osc.stop(now + idx * (durSec + 0.04) + durSec + 0.01);
    });
  } catch {}
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator && !wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
      });
    }
  } catch {}
}

function releaseWakeLock() {
  if (wakeLockSentinel) {
    wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  }
}

export function isAlertActiveFor(region, id, dirKey = "") {
  const a = store.alertTarget;
  return !!(a && a.region === region && String(a.id) === String(id) && (a.dirKey || "") === (dirKey || ""));
}

export function toggleSignalAlert({ region, id, dirKey = "", name, currentPhase }, showToast) {
  if (isAlertActiveFor(region, id, dirKey)) {
    clearSignalAlert();
    showToast("신호 알림을 껐어요");
    return false;
  }
  ensureAudio(); // Unlock audio context on direct user gesture
  requestWakeLock();
  store.alertTarget = {
    region,
    id: String(id),
    dirKey: dirKey || "",
    name: name || "신호등",
    lastPhase: currentPhase || "unset",
    firedPre: false,
  };
  store.emit("alert:changed", store.alertTarget);
  showToast("초록불 알림을 켰어요 · 화면이 켜져 있어 배터리가 더 소모될 수 있어요");
  return true;
}

export function clearSignalAlert() {
  if (!store.alertTarget) return;
  store.alertTarget = null;
  releaseWakeLock();
  store.emit("alert:changed", null);
}

/**
 * Evaluate active signal alert on every 1s tick.
 */
export function evaluateSignalAlert(currentPhase, remainingSec, showToast) {
  const a = store.alertTarget;
  if (!a || !currentPhase || currentPhase === "unset") return;

  // 5-second pre-warning while waiting on red
  if (currentPhase === "red" && remainingSec != null && remainingSec <= 5 && remainingSec > 0 && !a.firedPre) {
    a.firedPre = true;
    if (navigator.vibrate) try { navigator.vibrate([60, 50, 60]); } catch {}
    playTone([587.33], 0.12);
    showToast(a.name + " · 곧 초록불! (" + Math.ceil(remainingSec) + "초 전)");
  }

  // Green light transition!
  if (a.lastPhase !== "green" && currentPhase === "green") {
    if (navigator.vibrate) try { navigator.vibrate([120, 70, 180]); } catch {}
    playTone([659.25, 880.0], 0.16);
    showToast(a.name + " · 지금 초록불이에요!");
    clearSignalAlert();
    return;
  }

  // Reset pre-warning flag if cycled back into long red
  if (currentPhase === "red" && remainingSec != null && remainingSec > 10) {
    a.firedPre = false;
  }
  a.lastPhase = currentPhase;
}
