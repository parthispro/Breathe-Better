"""Breathe-Better — Flask application entry point.

Routes:
  GET /                                 -> index.html (SPA shell)
  GET /api/geocode?q=<city>             -> JSON list of matching locations
  GET /api/air-quality?lat=&lon=&city=  -> JSON AQI + pollutants + guidance
                                           + ventilation + comparator
  GET /api/compare?coords=&cities=      -> JSON multi-city batch AQI comparison

Security headers applied to every response:
  Content-Security-Policy, X-Content-Type-Options,
  X-Frame-Options, Referrer-Policy, Permissions-Policy

Caching:
  Thread-safe bounded OrderedDict (max 200 entries) with monotonic TTL (600 s).
"""

from __future__ import annotations

import concurrent.futures
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from typing import Any

from flask import Flask, Response, jsonify, render_template, request
from werkzeug.exceptions import HTTPException

from api import (
    APIError,
    geocode,
    get_air_quality,
    get_air_quality_batch,
    get_ventilation,
)
from aqi import (
    AQIComparison,
    AQIResult,
    build_aqi_comparison,
    calculate_aqi,
    get_age_and_kids_guidance,
    get_recommendation,
    interpret_ventilation,
)

app = Flask(__name__)
logger = logging.getLogger(__name__)

_CACHE_TTL: float = 600.0
_MAX_CACHE_ENTRIES: int = 200
_cache: OrderedDict[str, dict[str, Any]] = OrderedDict()
_cache_lock = threading.Lock()

_MIN_LAT = -90.0
_MAX_LAT = 90.0
_MIN_LON = -180.0
_MAX_LON = 180.0
_MAX_CITY_LEN = 100
_MIN_COMPARE_CITIES = 2
_MAX_COMPARE_CITIES = 4
_COORD_PAIR_LEN = 2

_CITY_RE = re.compile(r"^[\w\s,.\-\u0080-\uFFFF]+$", re.UNICODE)


def _cache_get(key: str) -> tuple[dict[str, Any] | None, bool]:
    """Return (data, is_cached). Evicts stale entries safely under lock."""
    with _cache_lock:
        entry = _cache.get(key)
        if entry is None:
            return None, False
        if time.monotonic() - float(entry["ts"]) < _CACHE_TTL:
            return entry["data"], True
        del _cache[key]
        return None, False


def _cache_set(key: str, data: dict[str, Any]) -> None:
    """Insert or refresh an entry in the bounded LRU/TTL cache under lock."""
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
        elif len(_cache) >= _MAX_CACHE_ENTRIES:
            _cache.popitem(last=False)
        _cache[key] = {"data": data, "ts": time.monotonic()}


@app.after_request
def add_security_headers(response: Response) -> Response:
    """Attach strict CSP and defensive security headers to every HTTP response."""
    csp = (
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self'; "
        "img-src 'self' data:; "
        "connect-src 'self'; "
        "frame-ancestors 'none'"
    )
    response.headers["Content-Security-Policy"] = csp
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "geolocation=(), microphone=()"
    return response


@app.errorhandler(HTTPException)
def handle_http_exception(exc: HTTPException) -> Response | tuple[Response, int]:
    """Return structured JSON errors for HTTP exceptions under /api/ routes."""
    if request.path.startswith("/api/"):
        status = exc.code or 500
        return jsonify({"error": exc.description or "Request failed"}), status
    return exc.get_response()


def _validate_city(raw: str) -> tuple[str, str | None]:
    """Strip, truncate, and validate a city query, returning (city, error_msg)."""
    city = raw.strip()[:_MAX_CITY_LEN]
    if not city:
        return "", "City name is required."
    if not _CITY_RE.match(city):
        return "", "City name contains invalid characters."
    return city, None


def _parse_lat_lon(raw_lat: str, raw_lon: str) -> tuple[float, float] | None:
    """Parse and range-check coordinate pair; return None if invalid."""
    try:
        lat = round(float(raw_lat), 6)
        lon = round(float(raw_lon), 6)
    except ValueError:
        return None
    if not (_MIN_LAT <= lat <= _MAX_LAT and _MIN_LON <= lon <= _MAX_LON):
        return None
    return lat, lon


def _build_aqi_summary(
    current: dict[str, float | None],
    external_indices: dict[str, float | None],
) -> tuple[AQIResult, AQIComparison]:
    """Compute CPCB AQI result and 3-standard comparator from raw readings."""
    aqi_result = calculate_aqi(current)
    comparison = build_aqi_comparison(
        aqi_result,
        external_indices.get("us_aqi"),
        external_indices.get("european_aqi"),
    )
    return aqi_result, comparison


def _parse_compare_params(
    raw_coords: str,
    raw_cities: str,
) -> tuple[list[tuple[float, float]], list[str]]:
    """Validate compare coordinates and city labels; raise ValueError if malformed."""
    if not raw_coords:
        raise ValueError("coords parameter is required")

    pairs_raw = [p.strip() for p in raw_coords.split(";") if p.strip()]
    if not (_MIN_COMPARE_CITIES <= len(pairs_raw) <= _MAX_COMPARE_CITIES):
        raise ValueError(
            f"Provide between {_MIN_COMPARE_CITIES} and {_MAX_COMPARE_CITIES} coordinate pairs"
        )

    coords: list[tuple[float, float]] = []
    for pair in pairs_raw:
        parts = pair.split(",")
        if len(parts) != _COORD_PAIR_LEN:
            raise ValueError(f"Invalid coordinate pair: {pair}")
        parsed = _parse_lat_lon(parts[0].strip(), parts[1].strip())
        if parsed is None:
            raise ValueError(f"Invalid or out-of-range coordinates: {pair}")
        coords.append(parsed)

    city_names = (
        [c.strip()[:_MAX_CITY_LEN] for c in raw_cities.split("|")]
        if raw_cities
        else []
    )
    while len(city_names) < len(coords):
        city_names.append(f"City {len(city_names) + 1}")

    return coords, city_names


def _resolve_compare_entries(
    coords: list[tuple[float, float]],
    city_names: list[str],
) -> list[dict[str, Any]]:
    """Populate compare entries using per-coordinate cache and batch-fetch misses."""
    items: list[dict[str, Any] | None] = [None] * len(coords)
    uncached: list[tuple[int, tuple[float, float]]] = []

    for idx, (lat, lon) in enumerate(coords):
        cached_item, hit = _cache_get(f"cmp:{lat:.4f},{lon:.4f}")
        if hit and cached_item is not None:
            copy_item = dict(cached_item)
            copy_item["city"] = city_names[idx] or str(copy_item.get("city", ""))
            items[idx] = copy_item
        else:
            uncached.append((idx, (lat, lon)))

    if uncached:
        batch = get_air_quality_batch([coord for _, coord in uncached])
        for batch_i, (orig_idx, (lat, lon)) in enumerate(uncached):
            if batch_i >= len(batch):
                continue
            r = batch[batch_i]
            aqi_result, comparison = _build_aqi_summary(
                dict(r["current"]),
                dict(r["external_indices"]),
            )
            entry: dict[str, Any] = {
                "city":       city_names[orig_idx],
                "lat":        r["lat"],
                "lon":        r["lon"],
                "grid_lat":   r["grid_lat"],
                "grid_lon":   r["grid_lon"],
                "current":    r["current"],
                "aqi":        aqi_result,
                "comparison": comparison,
                "timestamp":  r["timestamp"],
            }
            _cache_set(f"cmp:{lat:.4f},{lon:.4f}", entry)
            items[orig_idx] = entry

    return [it for it in items if it is not None]


@app.route("/")
def index() -> str:
    """Serve the single-page application shell."""
    return render_template("index.html")


@app.route("/api/geocode")
def api_geocode() -> Response | tuple[Response, int]:
    """Search matching cities via Open-Meteo Geocoding API."""
    q = request.args.get("q", "")
    city, err = _validate_city(q)
    if err is not None:
        return jsonify({"error": err}), 400
    try:
        return jsonify(geocode(city))
    except APIError as exc:
        logger.warning("Geocoding upstream failure for query %r: %s", city, exc)
        return jsonify({"error": str(exc)}), 503


@app.route("/api/air-quality")
def api_air_quality() -> Response | tuple[Response, int]:
    """Return AQI, pollutants, age guidance, dispersion, and comparator JSON."""
    raw_lat   = request.args.get("lat", "")
    raw_lon   = request.args.get("lon", "")
    city_name = request.args.get("city", "Unknown location")[:_MAX_CITY_LEN].strip()

    if not raw_lat or not raw_lon:
        return jsonify({"error": "lat and lon parameters are required"}), 400

    parsed = _parse_lat_lon(raw_lat, raw_lon)
    if parsed is None:
        return jsonify({"error": "Invalid or out-of-range coordinates"}), 400
    lat, lon = parsed

    cache_key = f"{lat:.4f},{lon:.4f}"
    cached_data, is_cached = _cache_get(cache_key)
    if is_cached and cached_data is not None:
        payload = dict(cached_data)
        payload["cached"] = True
        return jsonify(payload)

    executor = concurrent.futures.ThreadPoolExecutor(max_workers=2)
    aq_future = executor.submit(get_air_quality, lat, lon)
    wx_future = executor.submit(get_ventilation, lat, lon)

    try:
        raw = aq_future.result()
    except APIError as exc:
        wx_future.cancel()
        executor.shutdown(wait=False, cancel_futures=True)
        logger.warning("Air quality upstream failure (%s, %s): %s", lat, lon, exc)
        return jsonify({"error": str(exc)}), 503

    try:
        wx_raw = wx_future.result()
        ventilation = interpret_ventilation(
            wx_raw.get("wind_speed_ms"),
            wx_raw.get("wind_direction_deg"),
            wx_raw.get("boundary_layer_height_m"),
        )
    except (APIError, ValueError, TypeError, KeyError) as exc:
        logger.warning("Ventilation unavailable (%s, %s): %s", lat, lon, exc)
        ventilation = None
    finally:
        executor.shutdown(wait=True)

    aqi_result, comparison = _build_aqi_summary(
        dict(raw["current"]),
        dict(raw["external_indices"]),
    )
    result: dict[str, Any] = {
        "city":           city_name,
        "lat":            lat,
        "lon":            lon,
        "current":        raw["current"],
        "hourly":         raw["hourly"],
        "aqi":            aqi_result,
        "recommendation": get_recommendation(aqi_result["category"]),
        "age_guidance":   get_age_and_kids_guidance(aqi_result["category"]),
        "comparison":     comparison,
        "ventilation":    ventilation,
        "cached":         False,
        "timestamp":      raw["timestamp"],
    }

    _cache_set(cache_key, result)
    return jsonify(result)


@app.route("/api/compare")
def api_compare() -> Response | tuple[Response, int]:
    """Batch-compare 2-4 cities and detect shared ~45 km CAMS grid cells."""
    raw_coords = request.args.get("coords", "").strip()
    raw_cities = request.args.get("cities", "").strip()

    try:
        coords, city_names = _parse_compare_params(raw_coords, raw_cities)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    try:
        resolved = _resolve_compare_entries(coords, city_names)
    except APIError as exc:
        logger.warning("Compare upstream failure: %s", exc)
        return jsonify({"error": str(exc)}), 503

    valid_cells = [
        (round(float(it["grid_lat"]), 2), round(float(it["grid_lon"]), 2))
        for it in resolved
        if it.get("grid_lat") is not None and it.get("grid_lon") is not None
    ]
    shared_grid_warning = len(set(valid_cells)) < len(valid_cells)

    return jsonify({
        "cities":              resolved,
        "shared_grid_warning": shared_grid_warning,
    })


if __name__ == "__main__":
    app.run(
        debug=os.environ.get("FLASK_DEBUG") == "1",
        host="127.0.0.1",
        port=5000,
    )
