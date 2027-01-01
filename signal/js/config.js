export const FB_ROOT = "https://pyeongchon-signal-default-rtdb.firebaseio.com";
export const FB_STATE_BASE = FB_ROOT + "/state";
export const SIGNAL_RELAY = "https://signal-relay.hcp9980.workers.dev";

export const DEFAULT_VIEW = {
  lat: 37.399551,
  lng: 126.953433,
  lv: 3,
};

export const REGIONS = {
  seoul: {
    id: "seoul",
    name: "서울",
    fullName: "서울특별시",
    center: { lat: 37.556879, lng: 126.909397 },
    lv: 4,
    bounds: { minLat: 37.40, maxLat: 37.72, minLng: 126.75, maxLng: 127.20 },
    color: "#22e56d",
    supportsPed: true,
    supportsCar: true,
    defaultCount: 2758,
    sourceLabel: "T-Data 10381",
  },
  anyang: {
    id: "anyang",
    name: "안양",
    fullName: "안양 평촌",
    center: { lat: 37.399551, lng: 126.953433 },
    lv: 3,
    bounds: { minLat: 37.35, maxLat: 37.44, minLng: 126.90, maxLng: 127.00 },
    color: "#2be36d",
    supportsPed: true,
    supportsCar: false,
    defaultCount: 367,
    sourceLabel: "커뮤니티 실측",
  },
  ulsan: {
    id: "ulsan",
    name: "울산",
    fullName: "울산광역시",
    center: { lat: 35.5384, lng: 129.3114 },
    lv: 4,
    bounds: { minLat: 35.38, maxLat: 35.72, minLng: 129.05, maxLng: 129.55 },
    color: "#38bdf8",
    supportsPed: false,
    supportsCar: true,
    defaultCount: 402,
    sourceLabel: "공공데이터 15157604",
  },
};

export const DIRS = [
  { k: "nt", label: "북", short: "북", angle: 0, dx: 0, dy: 1, row: 0, col: 1, cardinal: true },
  { k: "et", label: "동", short: "동", angle: 90, dx: 1, dy: 0, row: 1, col: 2, cardinal: true },
  { k: "st", label: "남", short: "남", angle: 180, dx: 0, dy: -1, row: 2, col: 1, cardinal: true },
  { k: "wt", label: "서", short: "서", angle: 270, dx: -1, dy: 0, row: 1, col: 0, cardinal: true },
  { k: "ne", label: "북동", short: "북동", angle: 45, dx: 0.707, dy: 0.707, row: 0, col: 2, cardinal: false },
  { k: "se", label: "남동", short: "남동", angle: 135, dx: 0.707, dy: -0.707, row: 2, col: 2, cardinal: false },
  { k: "sw", label: "남서", short: "남서", angle: 225, dx: -0.707, dy: -0.707, row: 2, col: 0, cardinal: false },
  { k: "nw", label: "북서", short: "북서", angle: 315, dx: -0.707, dy: 0.707, row: 0, col: 0, cardinal: false },
];

export const DIR_BY_KEY = Object.fromEntries(DIRS.map(d => [d.k, d]));

export const TOD_LABELS = {
  morning: "출근",
  day: "낮",
  evening: "퇴근",
  night: "심야",
};

export const TOD_RANGES = {
  morning: "07–10시",
  day: "10–17시",
  evening: "17–21시",
  night: "21–07시",
};

export const LEARNED_TTL_MS = 4 * 60 * 60 * 1000;
export const SEOUL_COOLDOWN_MS = 15 * 1000;
export const SEOUL_DAILY_QUOTA = 1000;
export const ULSAN_POLL_MS = 20 * 1000;
export const SEOUL_SHEET_POLL_MS = 20 * 1000;

export const PHASE_COLORS = {
  green: { main: "#22e56d", stripe: "#16b857", dash: "#eafff1", soft: "rgba(34,229,109,0.14)", border: "rgba(34,229,109,0.45)", labelPed: "초록불", labelCar: "진행" },
  yellow: { main: "#f59e0b", stripe: "#d97706", dash: "#fef3c7", soft: "rgba(245,158,11,0.16)", border: "rgba(245,158,11,0.55)", labelPed: "정리(황색)", labelCar: "황색" },
  red: { main: "#ff4d42", stripe: "#e03b31", dash: "#ffeceb", soft: "rgba(255,77,66,0.14)", border: "rgba(255,77,66,0.45)", labelPed: "빨강불", labelCar: "정지" },
  unset: { main: "#64748b", stripe: "#64748b", dash: "#f1f5f9", soft: "rgba(100,116,139,0.14)", border: "rgba(100,116,139,0.4)", labelPed: "미측정", labelCar: "대기" },
};

// Preserve exact legacy localStorage keys for Anyang data compatibility
export const LS_KEYS = {
  custom: "pc_sig_custom_list",
  hidden: "pc_sig_hidden_ids",
  cfgPrefix: "pc_sig_cfg_",
  anchorPrefix: "pc_sig_anchor_",
  posPrefix: "pc_sig_pos_",
  groups: "pyeongchon_signal_groups_v1",
  tod: "pyeongchon_signal_tod_v1",
  favorites: "sig_v2_favorites",
  recentSearch: "sig_v2_recent_search",
  lastView: "sig_v2_last_view",
  introSeen: "sig_v2_intro_seen",
  seoulQuota: "sig_v2_seoul_quota",
};

export const DATA_URLS = {
  anyang: "crosswalks.json",
  seoul: "seoul_intersections.json?v=clean2",
  ulsan: "ulsan_intersections.json?v=clean2",
};
