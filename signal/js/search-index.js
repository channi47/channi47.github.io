import { distMeters } from "./signal-engine.js";

const CHOSEONG = [
  "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ",
  "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
];
const CHOSEONG_SET = new Set(CHOSEONG);

/**
 * Extract Korean initial consonants (choseong) from string while keeping alphanumerics.
 */
export function extractChoseong(str) {
  if (!str) return "";
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xac00 && code <= 0xd7a3) {
      out += CHOSEONG[Math.floor((code - 0xac00) / 588)];
    } else if (CHOSEONG_SET.has(str[i])) {
      out += str[i];
    } else if (/[a-zA-Z0-9]/.test(str[i])) {
      out += str[i].toLowerCase();
    }
  }
  return out;
}

export function normalizeQuery(str) {
  return String(str || "").toLowerCase().replace(/[\s·\-()]/g, "");
}

function isPureChoseongQuery(q) {
  if (!q) return false;
  for (let i = 0; i < q.length; i++) {
    if (!CHOSEONG_SET.has(q[i])) return false;
  }
  return true;
}

/**
 * Build unified flat search index across Seoul, Ulsan, and Anyang datasets.
 */
export function buildSearchIndex({ seoul = [], ulsan = [], anyang = [] }) {
  const list = [];

  for (const ix of seoul) {
    if (!ix || ix.lat == null || ix.lng == null) continue;
    const name = ix.name || ("서울 교차로 " + ix.id);
    list.push({
      region: "seoul",
      regionLabel: "서울",
      id: String(ix.id),
      name,
      sub: "서울 교차로 · ID " + ix.id,
      lat: ix.lat,
      lng: ix.lng,
      supportsPed: true,
      supportsCar: true,
      norm: normalizeQuery(name + " " + ix.id),
      cho: extractChoseong(name),
    });
  }

  for (const ix of ulsan) {
    if (!ix || ix.lat == null || ix.lng == null) continue;
    const id = String(ix.crsrdId);
    const name = ix.crsrdNm || ("울산 교차로 " + id);
    list.push({
      region: "ulsan",
      regionLabel: "울산",
      id,
      name,
      sub: "울산 교차로 · 차량 신호",
      lat: ix.lat,
      lng: ix.lng,
      supportsPed: false,
      supportsCar: true,
      norm: normalizeQuery(name + " " + id),
      cho: extractChoseong(name),
    });
  }

  for (const cw of anyang) {
    if (!cw || cw.lat == null || cw.lon == null) continue;
    if (cw.hasSignal === false && !cw.custom) continue;
    const isCar = cw.signalType === "car";
    const name = cw.name || "안양 횡단보도";
    const subParts = [cw.dong || "안양 평촌", cw.road || ""].filter(Boolean);
    const sub = subParts.join(" · ");
    list.push({
      region: "anyang",
      regionLabel: "안양",
      id: String(cw.id),
      name,
      sub,
      lat: cw.lat,
      lng: cw.lon,
      supportsPed: !isCar,
      supportsCar: isCar,
      norm: normalizeQuery(name + " " + sub),
      cho: extractChoseong(name + sub),
    });
  }

  return list;
}

/**
 * Search unified index with exact / prefix / choseong / substring ranking + proximity tiebreaker.
 * Optional mode ("ped" | "car" | null) filters results to signals supporting that mode.
 */
export function searchLocations(index, rawQuery, refCenter = null, limit = 25, mode = null) {
  const q = normalizeQuery(rawQuery);
  if (!q) return [];
  const choOnly = isPureChoseongQuery(q);
  const scored = [];

  for (let i = 0; i < index.length; i++) {
    const item = index[i];
    if (mode === "ped" && item.supportsPed === false) continue;
    if (mode === "car" && item.supportsCar === false) continue;
    let score = 0;

    if (choOnly) {
      if (item.cho === q) score = 95;
      else if (item.cho.startsWith(q)) score = 82;
      else if (item.cho.includes(q)) score = 64;
    } else {
      if (item.norm === q) score = 100;
      else if (item.norm.startsWith(q)) score = 88;
      else if (item.norm.includes(q)) score = 70;
      else if (item.cho.includes(q)) score = 55;
    }

    if (score === 0) continue;

    let dist = null;
    if (refCenter && Number.isFinite(refCenter.lat) && Number.isFinite(refCenter.lng)) {
      dist = distMeters(refCenter.lat, refCenter.lng, item.lat, item.lng);
      // Slight proximity boost (up to +8 points within 5km)
      score += Math.max(0, 8 - dist / 700);
    }
    scored.push({ item, score, dist });
  }

  scored.sort((a, b) => b.score - a.score || (a.dist ?? 1e9) - (b.dist ?? 1e9));
  return scored.slice(0, limit).map(x => ({ ...x.item, dist: x.dist }));
}
