import { LS_KEYS, SEOUL_DAILY_QUOTA } from "./config.js";

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function todayStr() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

function loadTodayQuota() {
  const saved = readJson(LS_KEYS.seoulQuota, { date: todayStr(), count: 0 });
  if (saved.date !== todayStr()) return { date: todayStr(), count: 0 };
  return saved;
}

const listeners = new Map();

export const store = {
  signalMode: "ped", // "ped" | "car"
  mapType: "ROADMAP", // "ROADMAP" | "HYBRID"
  filterStatus: "all", // "all" | "registered" | "unregistered"
  onlyCalibrated: false,
  onlyIntersections: false,

  // Datasets
  baseCrosswalks: [],
  allCrosswalks: [],
  seoulMap: [],
  ulsanMap: [],
  searchIndex: [],

  // Active viewport regions
  activeRegions: { seoul: false, anyang: true, ulsan: false },
  zoomLevel: 3,

  // Live API caches
  seoulLive: {}, // id -> { item, fetchedAt }
  ulsanLive: {}, // id -> rawItem
  ulsanPrevLive: {}, // id -> previous rawItem (for static 36000 dummy check)
  ulsanFetchedAt: 0,
  ulsanRegDt: "",

  // Learned cycle memory cache: "seoul:id" | "ulsan:id" -> { slot, at, dirs }
  learnedMem: {},

  // Selection & UI panels
  selected: null, // { region: "anyang"|"seoul"|"ulsan", id: string, focusDirKey?: string } | null
  sheetExpanded: false,
  drawMode: null, // null | "add" | "move"
  moveTargetId: null,
  favoritesOpen: false,

  // User persisted preferences
  favorites: readJson(LS_KEYS.favorites, []),
  recentSearches: readJson(LS_KEYS.recentSearch, []),

  // Active alert target: { region, id, dirKey, kind, name, lastPhase, firedPre } | null
  alertTarget: null,

  // GPS tracking state
  gps: { active: false, follow: false, lat: null, lng: null, accuracy: null },

  // Live sync status
  fbConnected: false,

  // Seoul daily API call tracking (browser local estimate)
  seoulQuota: loadTodayQuota(),

  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  },

  emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    set.forEach(fn => {
      try { fn(payload); } catch (err) { console.error("[store]", event, err); }
    });
  },

  isFavorite(region, id) {
    return this.favorites.some(f => f.region === region && f.id === String(id));
  },

  toggleFavorite(entry) {
    const id = String(entry.id);
    const idx = this.favorites.findIndex(f => f.region === entry.region && f.id === id);
    let added = false;
    if (idx >= 0) {
      this.favorites.splice(idx, 1);
    } else {
      this.favorites.unshift({
        region: entry.region,
        id,
        name: entry.name,
        lat: entry.lat,
        lng: entry.lng,
        addedAt: Date.now(),
      });
      if (this.favorites.length > 30) this.favorites.length = 30;
      added = true;
    }
    writeJson(LS_KEYS.favorites, this.favorites);
    this.emit("favorites", this.favorites);
    return added;
  },

  addRecentSearch(item) {
    const id = String(item.id);
    this.recentSearches = this.recentSearches.filter(r => !(r.region === item.region && r.id === id));
    this.recentSearches.unshift({
      region: item.region,
      regionLabel: item.regionLabel,
      id,
      name: item.name,
      sub: item.sub,
      lat: item.lat,
      lng: item.lng,
    });
    if (this.recentSearches.length > 8) this.recentSearches.length = 8;
    writeJson(LS_KEYS.recentSearch, this.recentSearches);
  },

  clearRecentSearches() {
    this.recentSearches = [];
    writeJson(LS_KEYS.recentSearch, []);
  },

  saveLastView(lat, lng, lv) {
    writeJson(LS_KEYS.lastView, {
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      lv,
      at: Date.now(),
    });
  },

  loadLastView() {
    return readJson(LS_KEYS.lastView, null);
  },

  recordSeoulApiCall() {
    const t = todayStr();
    if (this.seoulQuota.date !== t) this.seoulQuota = { date: t, count: 0 };
    this.seoulQuota.count += 1;
    writeJson(LS_KEYS.seoulQuota, this.seoulQuota);
    this.emit("quota", this.seoulQuota);
  },

  getSeoulQuotaRemaining() {
    const t = todayStr();
    if (this.seoulQuota.date !== t) return SEOUL_DAILY_QUOTA;
    return Math.max(0, SEOUL_DAILY_QUOTA - this.seoulQuota.count);
  },
};
