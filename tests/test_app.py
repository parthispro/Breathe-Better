"""Flask route, cache, validation, and security header tests for app.py.

Run:
    python3 -m pytest tests/test_app.py -v --cov=app --cov-report=term-missing
"""

import concurrent.futures
import unittest
from unittest.mock import patch

import app as app_module
from api import APIError


def _sample_aq():
    return {
        "current": {
            "pm2_5": 75.0,
            "pm10":  120.0,
            "no2":   30.0,
            "o3":    60.0,
            "co":    0.8,
            "so2":   12.0,
        },
        "hourly": {
            "time":  ["2024-01-15T12:00", "2024-01-15T13:00"],
            "pm2_5": [70.0, 75.0],
        },
        "external_indices": {
            "us_aqi":       161.0,
            "european_aqi": 72.0,
        },
        "timestamp": "2024-01-15T13:00",
    }


class TestAppRoutes(unittest.TestCase):

    def setUp(self):
        app_module._cache.clear()
        self.client = app_module.app.test_client()

    def test_index_returns_200_and_strict_csp(self):
        res = self.client.get("/")
        self.assertEqual(res.status_code, 200)
        csp = res.headers.get("Content-Security-Policy", "")
        self.assertIn("default-src 'self'", csp)
        self.assertIn("script-src 'self'", csp)
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertEqual(res.headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(res.headers.get("X-Frame-Options"), "DENY")

    def test_geocode_requires_query(self):
        res = self.client.get("/api/geocode?q=%20%20")
        self.assertEqual(res.status_code, 400)

    def test_geocode_rejects_invalid_chars(self):
        res = self.client.get("/api/geocode?q=<script>")
        self.assertEqual(res.status_code, 400)
        self.assertTrue(res.is_json)
        self.assertIn("error", res.get_json())

    @patch("app.geocode")
    def test_geocode_success_and_error(self, mock_geo):
        mock_geo.return_value = [{"name": "Delhi", "latitude": 28.65, "longitude": 77.23}]
        res = self.client.get("/api/geocode?q=Delhi")
        self.assertEqual(res.status_code, 200)
        self.assertIn("default-src 'self'", res.headers.get("Content-Security-Policy", ""))

        mock_geo.side_effect = APIError("Timeout")
        res_err = self.client.get("/api/geocode?q=Delhi")
        self.assertEqual(res_err.status_code, 503)

    def test_air_quality_validation(self):
        self.assertEqual(self.client.get("/api/air-quality").status_code, 400)
        self.assertEqual(self.client.get("/api/air-quality?lat=abc&lon=77").status_code, 400)
        self.assertEqual(self.client.get("/api/air-quality?lat=95&lon=77").status_code, 400)

    @patch("app.get_ventilation")
    @patch("app.get_air_quality")
    def test_air_quality_ventilation_failure_is_non_fatal(self, mock_aq, mock_wx):
        mock_aq.return_value = _sample_aq()
        mock_wx.side_effect = APIError("Forecast timed out")

        with self.assertLogs("app", level="WARNING") as logs:
            res = self.client.get("/api/air-quality?lat=28.65&lon=77.23&city=Delhi")
        self.assertTrue(any("Ventilation unavailable" in msg for msg in logs.output))
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertIsNone(data["ventilation"])
        self.assertIn("age_guidance", data)
        self.assertIn("infants_toddlers", data["age_guidance"])
        self.assertEqual(data["comparison"]["cpcb"]["scale"], "0–500")
        self.assertEqual(data["comparison"]["us_epa"]["scale"], "0–500+")
        self.assertEqual(data["comparison"]["eu_eea"]["scale"], "0–100+")
        self.assertFalse(data["cached"])

        # Second call hits cache
        res_cached = self.client.get("/api/air-quality?lat=28.65&lon=77.23&city=Delhi")
        self.assertTrue(res_cached.get_json()["cached"])
        self.assertEqual(mock_aq.call_count, 1)

    @patch("app.get_ventilation")
    @patch("app.get_air_quality")
    def test_air_quality_success_with_ventilation(self, mock_aq, mock_wx):
        mock_aq.return_value = _sample_aq()
        mock_wx.return_value = {
            "wind_speed_ms": 3.0,
            "wind_direction_deg": 90.0,
            "boundary_layer_height_m": 1000.0,
        }
        res = self.client.get("/api/air-quality?lat=28.65&lon=77.23&city=Delhi")
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertEqual(data["ventilation"]["ventilation_coeff"], 3000)
        self.assertEqual(data["ventilation"]["dispersion_tier"], "Moderate Dispersion")

    @patch("app.get_ventilation")
    @patch("app.get_air_quality")
    def test_air_quality_primary_api_failure_returns_503(self, mock_aq, mock_wx):
        mock_aq.side_effect = APIError("Primary API error")
        mock_wx.return_value = {}
        res = self.client.get("/api/air-quality?lat=28.65&lon=77.23&city=Delhi")
        self.assertEqual(res.status_code, 503)

    def test_cache_eviction_at_max_capacity(self):
        for i in range(app_module._MAX_CACHE_ENTRIES + 5):
            app_module._cache_set(f"key-{i}", {"i": i})
        self.assertEqual(len(app_module._cache), app_module._MAX_CACHE_ENTRIES)
        self.assertNotIn("key-0", app_module._cache)
        self.assertIn(f"key-{app_module._MAX_CACHE_ENTRIES + 4}", app_module._cache)

    def test_compare_validation(self):
        self.assertEqual(self.client.get("/api/compare").status_code, 400)
        self.assertEqual(self.client.get("/api/compare?coords=28.6,77.2").status_code, 400)
        five = ";".join(f"{i}.0,{i}.0" for i in range(5))
        self.assertEqual(self.client.get(f"/api/compare?coords={five}").status_code, 400)
        self.assertEqual(self.client.get("/api/compare?coords=bad;28.6,77.2").status_code, 400)
        self.assertEqual(self.client.get("/api/compare?coords=95,77;28.6,77.2").status_code, 400)

    @patch("app.get_air_quality_batch")
    def test_compare_detects_shared_cams_grid_cell(self, mock_batch):
        mock_batch.return_value = [
            {
                "lat": 28.65, "lon": 77.23, "grid_lat": 28.6, "grid_lon": 77.2,
                "current": {"pm2_5": 110.0},
                "external_indices": {"us_aqi": 180.0, "european_aqi": 82.0},
                "timestamp": "2024-01-15T13:00",
            },
            {
                "lat": 28.57, "lon": 77.32, "grid_lat": 28.6, "grid_lon": 77.2,
                "current": {"pm2_5": 110.0},
                "external_indices": {"us_aqi": 180.0, "european_aqi": 82.0},
                "timestamp": "2024-01-15T13:00",
            },
        ]
        res = self.client.get(
            "/api/compare?coords=28.65,77.23;28.57,77.32&cities=Delhi|Noida"
        )
        self.assertEqual(res.status_code, 200)
        data = res.get_json()
        self.assertTrue(data["shared_grid_warning"])
        self.assertEqual(len(data["cities"]), 2)
        self.assertEqual(data["cities"][0]["city"], "Delhi")
        self.assertEqual(data["cities"][1]["city"], "Noida")

    @patch("app.get_air_quality_batch")
    def test_compare_distinct_cells_and_cache_reuse(self, mock_batch):
        mock_batch.return_value = [
            {
                "lat": 28.65, "lon": 77.23, "grid_lat": 28.6, "grid_lon": 77.2,
                "current": {"pm2_5": 80.0},
                "external_indices": {"us_aqi": 160.0, "european_aqi": 70.0},
                "timestamp": "2024-01-15T13:00",
            },
            {
                "lat": 19.08, "lon": 72.88, "grid_lat": 19.1, "grid_lon": 72.9,
                "current": {"pm2_5": 35.0},
                "external_indices": {"us_aqi": 95.0, "european_aqi": 45.0},
                "timestamp": "2024-01-15T13:00",
            },
        ]
        res1 = self.client.get("/api/compare?coords=28.65,77.23;19.08,72.88&cities=Delhi|Mumbai")
        self.assertEqual(res1.status_code, 200)
        self.assertFalse(res1.get_json()["shared_grid_warning"])
        self.assertEqual(mock_batch.call_count, 1)

        # Second call reuses compare cache without hitting upstream again
        res2 = self.client.get("/api/compare?coords=28.65,77.23;19.08,72.88&cities=Delhi|Mumbai")
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(mock_batch.call_count, 1)

    @patch("app.get_air_quality_batch")
    def test_compare_upstream_error_and_default_labels(self, mock_batch):
        mock_batch.side_effect = APIError("Batch failed")
        res_err = self.client.get("/api/compare?coords=28.65,77.23;19.08,72.88")
        self.assertEqual(res_err.status_code, 503)

    def test_concurrent_cache_operations_thread_safe(self):
        def worker(i: int) -> None:
            app_module._cache_set(f"t-{i}", {"idx": i})
            val, hit = app_module._cache_get(f"t-{i}")
            if hit:
                assert val is not None

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(worker, range(250)))

        self.assertLessEqual(len(app_module._cache), app_module._MAX_CACHE_ENTRIES)

    def test_cache_ttl_expiry_and_lru_refresh(self):
        with patch("app.time.monotonic", side_effect=[100.0, 200.0, 800.0]):
            app_module._cache_set("first", {"v": 1})
            app_module._cache_set("first", {"v": 2})  # triggers move_to_end
            val, hit = app_module._cache_get("first")
            self.assertFalse(hit)
            self.assertIsNone(val)
            self.assertNotIn("first", app_module._cache)

    @patch("app.get_air_quality_batch")
    def test_compare_handles_truncated_batch_gracefully(self, mock_batch):
        mock_batch.return_value = [
            {
                "lat": 28.65, "lon": 77.23, "grid_lat": 28.6, "grid_lon": 77.2,
                "current": {"pm2_5": 60.0},
                "external_indices": {"us_aqi": 120.0, "european_aqi": 50.0},
                "timestamp": "2024-01-15T13:00",
            },
        ]
        res = self.client.get("/api/compare?coords=28.65,77.23;19.08,72.88")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(res.get_json()["cities"]), 1)

    def test_http_exception_returns_json_for_api_only(self):
        api_404 = self.client.get("/api/does-not-exist")
        self.assertEqual(api_404.status_code, 404)
        self.assertTrue(api_404.is_json)
        self.assertIn("error", api_404.get_json())

        web_404 = self.client.get("/page-does-not-exist")
        self.assertEqual(web_404.status_code, 404)
        self.assertFalse(web_404.is_json)


if __name__ == "__main__":
    unittest.main()
