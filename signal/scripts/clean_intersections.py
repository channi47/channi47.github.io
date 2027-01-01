#!/usr/bin/env python3
"""Clean and optimize Seoul & Ulsan intersection geometry JSON datasets.

Operations:
1. Deduplicate identical or near-identical (<3m midpoint) direction geometries
   within each intersection while preserving API direction keys via `{"ref": "<canonicalKey>"}`.
   Priority: src=="osm" > src=="road", cardinal (nt/et/st/wt) > diagonal (ne/se/sw/nw).
2. Recalculate abnormal `src=="road"` stripe vectors whose angle is closer to
   parallel than perpendicular (|cos(theta)| > 0.5) relative to the outward
   intersection-center -> approach-road vector.
3. Quantize coordinates to 6 decimal places (~0.11m precision) and write compact JSON.
"""

import json
import math
import os
import sys

CARDINAL = {"nt", "et", "st", "wt"}
DIR_ORDER = ["nt", "et", "st", "wt", "ne", "se", "sw", "nw"]


def dist_sq_m(lat1, lng1, lat2, lng2):
    cos_lat = math.cos(math.radians((lat1 + lat2) / 2.0))
    dy = (lat2 - lat1) * 111320.0
    dx = (lng2 - lng1) * 111320.0 * cos_lat
    return dx * dx + dy * dy


def round_pt(pt):
    return [round(float(pt[0]), 6), round(float(pt[1]), 6)]


def fix_road_vector(ix_lat, ix_lng, p1, p2):
    mid_lat = (p1[0] + p2[0]) / 2.0
    mid_lng = (p1[1] + p2[1]) / 2.0
    cos_lat_m = 111320.0 * math.cos(math.radians(ix_lat))

    ox = (mid_lng - ix_lng) * cos_lat_m
    oy = (mid_lat - ix_lat) * 111320.0
    sx = (p2[1] - p1[1]) * cos_lat_m
    sy = (p2[0] - p1[0]) * 111320.0

    olen = math.hypot(ox, oy)
    slen = math.hypot(sx, sy)
    if olen <= 1.0 or slen <= 1.0:
        return round_pt(p1), round_pt(p2), False

    changed = False
    # Clamp road crosswalk distance from intersection center to realistic [10m..20m] (target 15m)
    if olen < 8.0 or olen > 22.0:
        ux, uy = ox / olen, oy / olen
        target_d = 15.0
        mid_lat = ix_lat + (uy * target_d) / 111320.0
        mid_lng = ix_lng + (ux * target_d) / cos_lat_m
        ox, oy, olen = ux * target_d, uy * target_d, target_d
        changed = True

    cos_a = abs(ox * sx + oy * sy) / (olen * slen)
    if cos_a <= 0.5 and not changed:
        return round_pt(p1), round_pt(p2), False

    if cos_a > 0.5:
        # Build perpendicular unit vector to outward approach vector
        px = -oy / olen
        py = ox / olen
        changed = True
    else:
        px = sx / slen
        py = sy / slen

    half_m = max(5.0, min(8.0, slen / 2.0))
    dlat = (py * half_m) / 111320.0
    dlng = (px * half_m) / cos_lat_m
    np1 = [round(mid_lat - dlat, 6), round(mid_lng - dlng, 6)]
    np2 = [round(mid_lat + dlat, 6), round(mid_lng + dlng, 6)]
    return np1, np2, changed


def clean_dataset(path):
    orig_size = os.path.getsize(path)
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)

    total_dirs = 0
    aliased_dirs = 0
    fixed_vectors = 0
    osm_kept = 0
    road_kept = 0

    cleaned = []
    for ix in data:
        new_ix = dict(ix)
        if "lat" in new_ix:
            new_ix["lat"] = round(float(new_ix["lat"]), 6)
        if "lng" in new_ix:
            new_ix["lng"] = round(float(new_ix["lng"]), 6)

        dirs = ix.get("dirs") or {}
        # Resolve any existing refs first so the script is idempotent
        resolved = {}
        for k, v in dirs.items():
            if not isinstance(v, dict):
                continue
            if "ref" in v and v["ref"] in dirs and isinstance(dirs[v["ref"]], dict):
                base = dirs[v["ref"]]
                if "p1" in base and "p2" in base:
                    resolved[k] = base
            elif "p1" in v and "p2" in v:
                resolved[k] = v

        # Sort keys by priority: osm > road, cardinal > diagonal, stable order
        def sort_key(k):
            v = resolved[k]
            is_osm = 0 if v.get("src") == "osm" else 1
            is_card = 0 if k in CARDINAL else 1
            idx = DIR_ORDER.index(k) if k in DIR_ORDER else 99
            return (is_osm, is_card, idx, k)

        ordered_keys = sorted(resolved.keys(), key=sort_key)
        canonical = []  # list of (key, p1, p2, mid_lat, mid_lng, src)
        new_dirs = {}

        for k in ordered_keys:
            total_dirs += 1
            v = resolved[k]
            src = v.get("src", "road")
            p1 = round_pt(v["p1"])
            p2 = round_pt(v["p2"])
            was_fixed = False
            if src != "osm":
                p1, p2, was_fixed = fix_road_vector(new_ix["lat"], new_ix["lng"], p1, p2)
            mid_lat = (p1[0] + p2[0]) / 2.0
            mid_lng = (p1[1] + p2[1]) / 2.0

            matched_key = None
            for ck, cp1, cp2, cmlat, cmlng, csrc in canonical:
                same_pts = (p1 == cp1 and p2 == cp2) or (p1 == cp2 and p2 == cp1)
                near_mid = dist_sq_m(mid_lat, mid_lng, cmlat, cmlng) < 9.0  # < 3m
                if same_pts or near_mid:
                    matched_key = ck
                    break

            if matched_key is not None:
                new_dirs[k] = {"ref": matched_key}
                aliased_dirs += 1
            else:
                if src != "osm":
                    if was_fixed:
                        fixed_vectors += 1
                    road_kept += 1
                else:
                    osm_kept += 1
                new_dirs[k] = {"p1": p1, "p2": p2, "src": src}
                canonical.append((k, p1, p2, mid_lat, mid_lng, src))

        new_ix["dirs"] = new_dirs
        cleaned.append(new_ix)

    with open(path, "w", encoding="utf-8") as f:
        json.dump(cleaned, f, ensure_ascii=False, separators=(",", ":"))

    new_size = os.path.getsize(path)
    pct = ((orig_size - new_size) / orig_size * 100.0) if orig_size else 0.0
    print(
        f"{os.path.basename(path)}: intersections={len(cleaned)}, total_dirs={total_dirs}, "
        f"canonical(osm={osm_kept}, road={road_kept}), aliased_dups={aliased_dirs}, "
        f"fixed_road_vectors={fixed_vectors}, size={orig_size:,} -> {new_size:,} bytes (-{pct:.1f}%)"
    )


if __name__ == "__main__":
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    targets = sys.argv[1:] or [
        os.path.join(base_dir, "seoul_intersections.json"),
        os.path.join(base_dir, "ulsan_intersections.json"),
    ]
    for t in targets:
        clean_dataset(t)
