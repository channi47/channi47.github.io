#!/usr/bin/env python3
"""Snap Seoul & Ulsan intersection directions to real OpenStreetMap crossings and road centerlines.

Queries the free OpenStreetMap Overpass API for:
  1. Actual mapped crosswalks (`footway=crossing` ways & `highway=crossing` nodes)
  2. Real road centerlines (`highway=primary|secondary|tertiary|...`)

Then upgrades `src=="road"` entries to real OSM crosswalks (`src=="osm"`) when a mapped
crossing exists in that compass sector, or snaps `road` stripes onto the exact road centerline
with perpendicular bearing. Finally runs `clean_intersections.clean_dataset()`.

Usage:
  python3 signal/scripts/snap_from_osm.py
"""

import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SIGNAL_DIR = os.path.dirname(SCRIPT_DIR)
sys.path.insert(0, SCRIPT_DIR)
from clean_intersections import clean_dataset  # noqa: E402

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

DIR_BEARINGS = {
    "nt": 0.0,
    "ne": 45.0,
    "et": 90.0,
    "se": 135.0,
    "st": 180.0,
    "sw": 225.0,
    "wt": 270.0,
    "nw": 315.0,
}


def bearing_deg(lat1, lng1, lat2, lng2):
    cos_lat = math.cos(math.radians((lat1 + lat2) / 2.0))
    dx = (lng2 - lng1) * cos_lat
    dy = lat2 - lat1
    return (math.degrees(math.atan2(dx, dy)) + 360.0) % 360.0


def angle_diff_deg(a, b):
    d = abs(a - b) % 360.0
    return 360.0 - d if d > 180.0 else d


def dist_m(lat1, lng1, lat2, lng2):
    cos_lat = math.cos(math.radians((lat1 + lat2) / 2.0))
    dy = (lat2 - lat1) * 111320.0
    dx = (lng2 - lng1) * 111320.0 * cos_lat
    return math.hypot(dx, dy)


def fetch_overpass(query):
    data = urllib.parse.urlencode({"data": query}).encode("utf-8")
    last_err = None
    for url in OVERPASS_URLS:
        for attempt in range(3):
            try:
                req = urllib.request.Request(
                    url,
                    data=data,
                    headers={"User-Agent": "channi47-signal-osm-snap/1.0"},
                )
                with urllib.request.urlopen(req, timeout=120) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except Exception as err:
                last_err = err
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"Overpass query failed: {last_err}")


def make_perpendicular_stripe(mid_lat, mid_lng, road_ux, road_uy, half_width_m=6.0):
    cos_lat_m = 111320.0 * math.cos(math.radians(mid_lat))
    px = -road_uy
    py = road_ux
    dlat = (py * half_width_m) / 111320.0
    dlng = (px * half_width_m) / cos_lat_m
    return (
        [round(mid_lat - dlat, 6), round(mid_lng - dlng, 6)],
        [round(mid_lat + dlat, 6), round(mid_lng + dlng, 6)],
    )


def build_spatial_grid(items, cell_deg=0.002):
    grid = {}
    for it in items:
        key = (int(it["lat"] / cell_deg), int(it["lng"] / cell_deg))
        grid.setdefault(key, []).append(it)
    return grid, cell_deg


def query_grid(grid, cell_deg, lat, lng, radius_cells=1):
    cx = int(lat / cell_deg)
    cy = int(lng / cell_deg)
    out = []
    for dx in range(-radius_cells, radius_cells + 1):
        for dy in range(-radius_cells, radius_cells + 1):
            out.extend(grid.get((cx + dx, cy + dy), []))
    return out


def parse_overpass_elements(elements):
    nodes = {}
    cross_ways = []
    road_segments = []

    for el in elements:
        if el.get("type") == "node":
            nodes[el["id"]] = (el["lat"], el["lon"], el.get("tags") or {})

    for el in elements:
        if el.get("type") != "way":
            continue
        tags = el.get("tags") or {}
        nds = el.get("nodes") or []
        coords = [nodes[nid][:2] for nid in nds if nid in nodes]
        if len(coords) < 2:
            continue

        if tags.get("footway") == "crossing" or tags.get("crossing"):
            p1, p2 = coords[0], coords[-1]
            cross_ways.append({
                "lat": (p1[0] + p2[0]) / 2.0,
                "lng": (p1[1] + p2[1]) / 2.0,
                "p1": [round(p1[0], 6), round(p1[1], 6)],
                "p2": [round(p2[0], 6), round(p2[1], 6)],
            })
        elif tags.get("highway"):
            for i in range(len(coords) - 1):
                a, b = coords[i], coords[i + 1]
                mlat = (a[0] + b[0]) / 2.0
                mlng = (a[1] + b[1]) / 2.0
                cos_lat_m = 111320.0 * math.cos(math.radians(mlat))
                vx = (b[1] - a[1]) * cos_lat_m
                vy = (b[0] - a[0]) * 111320.0
                vlen = math.hypot(vx, vy)
                if vlen < 1.0:
                    continue
                road_segments.append({
                    "lat": mlat,
                    "lng": mlng,
                    "ux": vx / vlen,
                    "uy": vy / vlen,
                })

    cross_nodes = []
    for nid, (lat, lng, tags) in nodes.items():
        if tags.get("highway") == "crossing":
            cross_nodes.append({"lat": lat, "lng": lng})

    return cross_ways, cross_nodes, road_segments


def snap_dataset(json_path, label):
    with open(json_path, "r", encoding="utf-8") as f:
        dataset = json.load(f)

    lats = [ix["lat"] for ix in dataset]
    lngs = [ix["lng"] for ix in dataset]
    min_lat, max_lat = min(lats) - 0.01, max(lats) + 0.01
    min_lng, max_lng = min(lngs) - 0.01, max(lngs) + 0.01

    print(f"[{label}] Querying OSM Overpass for bbox ({min_lat:.4f},{min_lng:.4f})..({max_lat:.4f},{max_lng:.4f})")
    query = (
        f"[out:json][timeout:120];"
        f"("
        f'  way["highway"~"^(trunk|primary|secondary|tertiary|unclassified|residential)$"]({min_lat},{min_lng},{max_lat},{max_lng});'
        f'  way["footway"="crossing"]({min_lat},{min_lng},{max_lat},{max_lng});'
        f'  node["highway"="crossing"]({min_lat},{min_lng},{max_lat},{max_lng});'
        f");"
        f"(._;>;);"
        f"out body;"
    )
    res = fetch_overpass(query)
    cross_ways, cross_nodes, road_segments = parse_overpass_elements(res.get("elements", []))
    print(f"[{label}] OSM elements: cross_ways={len(cross_ways)}, cross_nodes={len(cross_nodes)}, road_segments={len(road_segments)}")

    cw_grid, cell = build_spatial_grid(cross_ways, 0.002)
    cn_grid, _ = build_spatial_grid(cross_nodes, 0.002)
    rd_grid, _ = build_spatial_grid(road_segments, 0.002)

    upgraded_osm = 0
    snapped_road = 0

    for ix in dataset:
        ilat, ilng = ix["lat"], ix["lng"]
        dirs = ix.get("dirs") or {}
        near_cw = query_grid(cw_grid, cell, ilat, ilng, 1)
        near_cn = query_grid(cn_grid, cell, ilat, ilng, 1)
        near_rd = query_grid(rd_grid, cell, ilat, ilng, 1)

        for dk, v in list(dirs.items()):
            if not isinstance(v, dict) or "ref" in v or dk not in DIR_BEARINGS:
                continue
            if v.get("src") == "osm":
                continue

            target_deg = DIR_BEARINGS[dk]

            # 1) Try snapping to real OSM footway=crossing within 65m and +-30 deg
            best_cw = None
            best_score = 1e9
            for cw in near_cw:
                d = dist_m(ilat, ilng, cw["lat"], cw["lng"])
                if d < 5 or d > 65:
                    continue
                ang = angle_diff_deg(bearing_deg(ilat, ilng, cw["lat"], cw["lng"]), target_deg)
                if ang <= 30.0 and d + ang < best_score:
                    best_score = d + ang
                    best_cw = cw

            if best_cw:
                dirs[dk] = {"p1": best_cw["p1"], "p2": best_cw["p2"], "src": "osm"}
                upgraded_osm += 1
                continue

            # 2) Try OSM crossing node + nearest road segment for perpendicular stripe
            best_cn = None
            best_cn_score = 1e9
            for cn in near_cn:
                d = dist_m(ilat, ilng, cn["lat"], cn["lng"])
                if d < 5 or d > 65:
                    continue
                ang = angle_diff_deg(bearing_deg(ilat, ilng, cn["lat"], cn["lng"]), target_deg)
                if ang <= 30.0 and d + ang < best_cn_score:
                    best_cn_score = d + ang
                    best_cn = cn

            if best_cn:
                best_rd = min(
                    near_rd,
                    key=lambda r: dist_m(best_cn["lat"], best_cn["lng"], r["lat"], r["lng"]),
                    default=None,
                )
                if best_rd and dist_m(best_cn["lat"], best_cn["lng"], best_rd["lat"], best_rd["lng"]) < 30:
                    p1, p2 = make_perpendicular_stripe(best_cn["lat"], best_cn["lng"], best_rd["ux"], best_rd["uy"])
                    dirs[dk] = {"p1": p1, "p2": p2, "src": "osm"}
                    upgraded_osm += 1
                    continue

            # 3) Fallback: snap `road` stripe onto nearest OSM road segment in that compass sector
            best_rd = None
            best_rd_score = 1e9
            for r in near_rd:
                d = dist_m(ilat, ilng, r["lat"], r["lng"])
                if d < 8 or d > 55:
                    continue
                ang = angle_diff_deg(bearing_deg(ilat, ilng, r["lat"], r["lng"]), target_deg)
                if ang <= 28.0 and d + ang < best_rd_score:
                    best_rd_score = d + ang
                    best_rd = r

            if best_rd:
                # Project 15m outward from intersection center along road axis (towards road midpoint)
                cos_lat_m = 111320.0 * math.cos(math.radians(ilat))
                dx_r = (best_rd["lng"] - ilng) * cos_lat_m
                dy_r = (best_rd["lat"] - ilat) * 111320.0
                sign = 1.0 if (dx_r * best_rd["ux"] + dy_r * best_rd["uy"]) >= 0 else -1.0
                c_lat = ilat + (sign * best_rd["uy"] * 15.0) / 111320.0
                c_lng = ilng + (sign * best_rd["ux"] * 15.0) / cos_lat_m
                p1, p2 = make_perpendicular_stripe(c_lat, c_lng, best_rd["ux"], best_rd["uy"])
                dirs[dk] = {"p1": p1, "p2": p2, "src": "road"}
                snapped_road += 1

    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(dataset, f, ensure_ascii=False, separators=(",", ":"))

    print(f"[{label}] Snapped: upgraded_to_osm={upgraded_osm}, snapped_road_vectors={snapped_road}")
    clean_dataset(json_path)


if __name__ == "__main__":
    snap_dataset(os.path.join(SIGNAL_DIR, "seoul_intersections.json"), "Seoul")
    snap_dataset(os.path.join(SIGNAL_DIR, "ulsan_intersections.json"), "Ulsan")
