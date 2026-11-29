"""Open-Meteo Air Quality and Weather Forecast API client.

Endpoints used (all free — no API key required):
  Geocoding:   https://geocoding-api.open-meteo.com/v1/search
  Air quality: https://air-quality-api.open-meteo.com/v1/air-quality
  Forecast:    https://api.open-meteo.com/v1/forecast

Unit notes:
  Open-Meteo reports carbon_monoxide in ug/m^3.
  CPCB AQI breakpoints for CO use mg/m^3; this module divides CO by 1 000.
  wind_speed_10m defaults to km/h; wind_speed_unit=ms requests m/s directly.

Python 3.15 async upgrade path (see requirements-py315.txt):
  Replace `_fetch_json` internals with `httpx.AsyncClient`.
"""

from __future__ import annotations

import time
from typing import Any, TypedDict

import requests
from requests.exceptions import RequestException, Timeout

GEOCODE_URL          = "https://geocoding-api.open-meteo.com/v1/search"
AIR_QUALITY_URL      = "https://air-quality-api.open-meteo.com/v1/air-quality"
FORECAST_URL         = "https://api.open-meteo.com/v1/forecast"
REQUEST_TIMEOUT      = 8  # seconds
FORECAST_TIMEOUT     = 4  # strict cap because ventilation runs alongside air quality
_HOURLY_WINDOW_HOURS = 24

_HOURLY_VARS = [
    "pm10",
    "pm2_5",
    "nitrogen_dioxide",
    "ozone",
    "carbon_monoxide",
    "sulphur_dioxide",
]

_CURRENT_EXTRA = ["us_aqi", "european_aqi"]

_VENTILATION_VARS = (
    "wind_speed_10m",
    "wind_direction_10m",
    "boundary_layer_height",
)


class GeocodeLocation(TypedDict):
    """Normalized geocoding search match."""

    name: str
    country: str
    admin1: str
    latitude: float
    longitude: float


class PollutantReadings(TypedDict):
    """Current pollutant snapshot in CPCB units."""

    pm2_5: float | None
    pm10: float | None
    no2: float | None
    o3: float | None
    co: float | None
    so2: float | None


class ExternalIndices(TypedDict):
    """Non-CPCB benchmark indices returned alongside pollutant readings."""

    us_aqi: float | None
    european_aqi: float | None


class HourlySeries(TypedDict):
    """24-hour historical series for charting."""

    time: list[str]
    pm2_5: list[float | None]
    pm10: list[float | None]
    no2: list[float | None]
    o3: list[float | None]
    co: list[float | None]
    so2: list[float | None]


class AirQualityPayload(TypedDict):
    """Normalized single-location air-quality payload."""

    current: PollutantReadings
    hourly: HourlySeries
    external_indices: ExternalIndices
    timestamp: str


class VentilationPayload(TypedDict):
    """Normalized meteorological dispersion fields."""

    wind_speed_ms: float | None
    wind_direction_deg: float | None
    boundary_layer_height_m: float | None


class BatchAirQualityItem(TypedDict):
    """Normalized single coordinate entry inside a batch response."""

    lat: float | None
    lon: float | None
    grid_lat: float | None
    grid_lon: float | None
    current: PollutantReadings
    external_indices: ExternalIndices
    timestamp: str


class APIError(Exception):
    """Raised when an external API call fails for any reason."""


def _fetch_json(
    url: str,
    params: dict[str, object],
    timeout: float,
    context: str,
) -> Any:  # noqa: ANN401 - upstream JSON schema varies by Open-Meteo endpoint
    """Issue a GET request and return parsed JSON, raising APIError on failure."""
    try:
        response = requests.get(url, params=params, timeout=timeout)
        response.raise_for_status()
        return response.json()
    except Timeout as exc:
        raise APIError(f"{context} timed out. Please try again.") from exc
    except (RequestException, ValueError) as exc:
        raise APIError(f"{context} failed: {exc}") from exc


def _safe(val: object) -> float | None:
    return float(val) if isinstance(val, (int, float)) else None


def _co_to_mg(val: object) -> float | None:
    """Convert CO from ug/m^3 (Open-Meteo) to mg/m^3 (CPCB)."""
    return float(val) / 1000.0 if isinstance(val, (int, float)) else None


def _parse_current(current_raw: dict[str, object]) -> PollutantReadings:
    """Normalize Open-Meteo current pollutant keys into CPCB-unit short keys."""
    return {
        "pm2_5": _safe(current_raw.get("pm2_5")),
        "pm10":  _safe(current_raw.get("pm10")),
        "no2":   _safe(current_raw.get("nitrogen_dioxide")),
        "o3":    _safe(current_raw.get("ozone")),
        "co":    _co_to_mg(current_raw.get("carbon_monoxide")),
        "so2":   _safe(current_raw.get("sulphur_dioxide")),
    }


def _parse_external_indices(current_raw: dict[str, object]) -> ExternalIndices:
    """Extract US EPA and EU EEA AQI values from an Open-Meteo current block."""
    return {
        "us_aqi":       _safe(current_raw.get("us_aqi")),
        "european_aqi": _safe(current_raw.get("european_aqi")),
    }


def _parse_hourly(hourly_raw: dict[str, object]) -> HourlySeries:
    """Normalize Open-Meteo hourly arrays and slice to the trailing 24 hours."""
    raw_time = hourly_raw.get("time")
    raw_pm25 = hourly_raw.get("pm2_5")
    raw_pm10 = hourly_raw.get("pm10")
    raw_no2  = hourly_raw.get("nitrogen_dioxide")
    raw_o3   = hourly_raw.get("ozone")
    raw_co   = hourly_raw.get("carbon_monoxide")
    raw_so2  = hourly_raw.get("sulphur_dioxide")

    time_list  = [str(v) for v in raw_time] if isinstance(raw_time, list) else []
    pm25_list  = [_safe(v) for v in raw_pm25] if isinstance(raw_pm25, list) else []
    pm10_list  = [_safe(v) for v in raw_pm10] if isinstance(raw_pm10, list) else []
    no2_list   = [_safe(v) for v in raw_no2] if isinstance(raw_no2, list) else []
    o3_list    = [_safe(v) for v in raw_o3] if isinstance(raw_o3, list) else []
    co_list    = [_co_to_mg(v) for v in raw_co] if isinstance(raw_co, list) else []
    so2_list   = [_safe(v) for v in raw_so2] if isinstance(raw_so2, list) else []

    return {
        "time":  time_list[-_HOURLY_WINDOW_HOURS:],
        "pm2_5": pm25_list[-_HOURLY_WINDOW_HOURS:],
        "pm10":  pm10_list[-_HOURLY_WINDOW_HOURS:],
        "no2":   no2_list[-_HOURLY_WINDOW_HOURS:],
        "o3":    o3_list[-_HOURLY_WINDOW_HOURS:],
        "co":    co_list[-_HOURLY_WINDOW_HOURS:],
        "so2":   so2_list[-_HOURLY_WINDOW_HOURS:],
    }


def geocode(city: str) -> list[GeocodeLocation]:
    """Search Open-Meteo Geocoding API for cities matching *city*.

    Returns:
        List of matching location dictionaries filtered to valid coordinates.

    Raises:
        APIError: On timeout, malformed payload, or any HTTP/network error.
    """
    data = _fetch_json(
        GEOCODE_URL,
        params={
            "name":     city,
            "count":    6,
            "language": "en",
            "format":   "json",
        },
        timeout=REQUEST_TIMEOUT,
        context="Geocoding request",
    )

    results = (data.get("results") if isinstance(data, dict) else None) or []
    return [
        {
            "name":      str(r.get("name", "")),
            "country":   str(r.get("country", "")),
            "admin1":    str(r.get("admin1", "")),
            "latitude":  float(r["latitude"]),
            "longitude": float(r["longitude"]),
        }
        for r in results
        if isinstance(r, dict)
        and isinstance(r.get("latitude"), (int, float))
        and isinstance(r.get("longitude"), (int, float))
    ]


def get_air_quality(lat: float, lon: float) -> AirQualityPayload:
    """Fetch current, external AQI indices, and past-24h air quality from Open-Meteo.

    Raises:
        APIError: On timeout, malformed payload, or any HTTP/network error.
    """
    data = _fetch_json(
        AIR_QUALITY_URL,
        params={
            "latitude":      lat,
            "longitude":     lon,
            "hourly":        ",".join(_HOURLY_VARS),
            "current":       ",".join(_HOURLY_VARS + _CURRENT_EXTRA),
            "timezone":      "auto",
            "past_days":     1,
            "forecast_days": 0,
        },
        timeout=REQUEST_TIMEOUT,
        context="Air quality request",
    )

    current_raw = (data.get("current") if isinstance(data, dict) else None) or {}
    hourly_raw  = (data.get("hourly") if isinstance(data, dict) else None) or {}
    timestamp_raw = current_raw.get("time")
    timestamp = str(timestamp_raw) if timestamp_raw else time.strftime("%Y-%m-%dT%H:%M")

    return {
        "current":          _parse_current(current_raw),
        "hourly":           _parse_hourly(hourly_raw),
        "external_indices": _parse_external_indices(current_raw),
        "timestamp":        timestamp,
    }


def get_ventilation(lat: float, lon: float) -> VentilationPayload:
    """Fetch current wind speed (m/s), wind direction (deg), and PBL height (m).

    Raises:
        APIError: On timeout, malformed payload, or any HTTP/network error.
    """
    data = _fetch_json(
        FORECAST_URL,
        params={
            "latitude":        lat,
            "longitude":       lon,
            "current":         ",".join(_VENTILATION_VARS),
            "wind_speed_unit": "ms",
            "timezone":        "auto",
            "forecast_days":   1,
        },
        timeout=FORECAST_TIMEOUT,
        context="Forecast ventilation request",
    )

    cur = (data.get("current") if isinstance(data, dict) else None) or {}
    return {
        "wind_speed_ms":           _safe(cur.get("wind_speed_10m")),
        "wind_direction_deg":      _safe(cur.get("wind_direction_10m")),
        "boundary_layer_height_m": _safe(cur.get("boundary_layer_height")),
    }


def get_air_quality_batch(
    coords: list[tuple[float, float]],
) -> list[BatchAirQualityItem]:
    """Batch-fetch current air quality for 1-4 coordinate pairs in one HTTP call.

    Open-Meteo returns a dict for 1 coordinate and a JSON list for 2+ coordinates;
    this function normalizes both to a list.

    Raises:
        APIError: On timeout, malformed payload, or any HTTP/network error.
    """
    if not coords:
        return []

    data = _fetch_json(
        AIR_QUALITY_URL,
        params={
            "latitude":  ",".join(str(c[0]) for c in coords),
            "longitude": ",".join(str(c[1]) for c in coords),
            "current":   ",".join(_HOURLY_VARS + _CURRENT_EXTRA),
            "timezone":  "auto",
        },
        timeout=REQUEST_TIMEOUT,
        context="Batch air quality request",
    )

    if isinstance(data, dict):
        results: list[object] = [data]
    elif isinstance(data, list):
        results = data
    else:
        raise APIError("Batch air quality request failed: unexpected payload format.")

    output: list[BatchAirQualityItem] = []
    for i, item in enumerate(results):
        if not isinstance(item, dict):
            continue
        req_lat, req_lon = coords[i] if i < len(coords) else (None, None)
        cur_raw = item.get("current")
        cur_dict = cur_raw if isinstance(cur_raw, dict) else {}
        ts_raw = cur_dict.get("time")
        timestamp = str(ts_raw) if ts_raw else time.strftime("%Y-%m-%dT%H:%M")
        output.append({
            "lat":              req_lat,
            "lon":              req_lon,
            "grid_lat":         _safe(item.get("latitude")),
            "grid_lon":         _safe(item.get("longitude")),
            "current":          _parse_current(cur_dict),
            "external_indices": _parse_external_indices(cur_dict),
            "timestamp":        timestamp,
        })

    return output
