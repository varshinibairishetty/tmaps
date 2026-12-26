"""
ai-service/tests/test_risk_calculator.py

Unit tests for Python reference implementation of rule-based accident risk calculation.
Verifies Rt formula, bounded scores, heavy vehicle weighting, and congestion penalties.
"""

import pytest
import sys
import os

# Add parent directory to sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from risk_calculator import calculate_risk_score, get_risk_category


class TestRiskCategoryMapping:
    def test_low_risk_category(self):
        assert get_risk_category(0) == "Low"
        assert get_risk_category(20) == "Low"
        assert get_risk_category(34) == "Low"

    def test_medium_risk_category(self):
        assert get_risk_category(35) == "Medium"
        assert get_risk_category(50) == "Medium"
        assert get_risk_category(66) == "Medium"

    def test_high_risk_category(self):
        assert get_risk_category(67) == "High"
        assert get_risk_category(75) == "High"
        assert get_risk_category(84) == "High"

    def test_critical_risk_category(self):
        assert get_risk_category(85) == "Critical"
        assert get_risk_category(95) == "Critical"
        assert get_risk_category(100) == "Critical"


class TestCalculateRiskScore:
    def test_empty_detections(self):
        empty_data = {
            "summary": {"avg_vehicles_per_frame": 0, "by_class": {}},
            "frames": [{"vehicle_count": 0, "vehicles": []}]
        }
        res = calculate_risk_score(empty_data)
        assert 0 <= res["score"] <= 34
        assert res["category"] == "Low"
        assert "details" in res

    def test_score_bounds_capped_at_100(self):
        extreme_data = {
            "summary": {"avg_vehicles_per_frame": 80, "by_class": {"truck": 40, "bus": 40}},
            "frames": [{"vehicle_count": 80, "vehicles": [{"vehicle_class": "truck"}] * 80}]
        }
        res = calculate_risk_score(extreme_data)
        assert res["score"] <= 100
        assert res["category"] == "Critical"

    def test_fleet_mix_penalty_increases_score(self):
        cars_only = {
            "summary": {"avg_vehicles_per_frame": 12, "by_class": {"car": 12}},
            "frames": [{"vehicle_count": 12, "vehicles": [{"vehicle_class": "car"}] * 12}]
        }
        heavy_fleet = {
            "summary": {"avg_vehicles_per_frame": 12, "by_class": {"truck": 6, "bus": 6}},
            "frames": [{"vehicle_count": 12, "vehicles": [{"vehicle_class": "truck"}] * 6 + [{"vehicle_class": "bus"}] * 6}]
        }
        res_cars = calculate_risk_score(cars_only)["score"]
        res_heavy = calculate_risk_score(heavy_fleet)["score"]
        assert res_heavy > res_cars

    def test_deterministic_consistency(self):
        data = {
            "summary": {"avg_vehicles_per_frame": 16, "by_class": {"car": 10, "bus": 4, "motorcycle": 2}},
            "frames": [{"vehicle_count": 16}]
        }
        score1 = calculate_risk_score(data)
        score2 = calculate_risk_score(data)
        assert score1["score"] == score2["score"]
        assert score1["category"] == score2["category"]


# ---------------------------------------------------------------------------
# T5.1: tier boundaries (mirror of backend/config/riskConfig.js TIERS)
# ---------------------------------------------------------------------------

class TestTierBoundaries:
    def test_boundaries_34_35(self):
        assert get_risk_category(34) == "Low"
        assert get_risk_category(35) == "Medium"

    def test_boundaries_66_67(self):
        assert get_risk_category(66) == "Medium"
        assert get_risk_category(67) == "High"

    def test_boundaries_84_85(self):
        assert get_risk_category(84) == "High"
        assert get_risk_category(85) == "Critical"


# ---------------------------------------------------------------------------
# T5.1: JS/Python parity. The SAME five fixtures and expected scores are
# hard-coded in backend/__tests__/riskIndex.test.js. Expected values were
# produced by running the real backend/utils/riskCalculator.js calculateRisk.
# ---------------------------------------------------------------------------

PARITY_FIXTURES = {
    # F1: zero-average fallback (JS: summary avg 0 -> currentCount 2). Old Python: 4.
    "F1_zero_avg_cars": (
        {"summary": {"avg_vehicles_per_frame": 0, "by_class": {}},
         "frames": [{"vehicle_count": 2, "vehicles": []}]},
        6,
    ),
    # F2: intermediate rounding (volume 6.5 must not be rounded to 6). Old Python: 18.
    "F2_intermediate_rounding": (
        {"summary": {"avg_vehicles_per_frame": 1.625, "by_class": {"truck": 1}},
         "frames": [{"vehicle_count": 1, "vehicles": [{"vehicle_class": "truck"}]}]},
        19,
    ),
    # F3: heavy congestion, density 80% (P_t > 0).
    "F3_heavy_congestion": (
        {"summary": {"avg_vehicles_per_frame": 20, "by_class": {"truck": 4, "car": 16}},
         "frames": [{"vehicle_count": 20, "vehicles": [{"vehicle_class": "truck"}] * 4 + [{"vehicle_class": "car"}] * 16}]},
        69,
    ),
    # F4: empty input.
    "F4_empty_ish": (
        {"summary": {"avg_vehicles_per_frame": 0, "by_class": {}},
         "frames": [{"vehicle_count": 0, "vehicles": []}]},
        0,
    ),
    # F5: mixed fleet (trucks, bus, motorcycles, cars).
    "F5_mixed_fleet": (
        {"summary": {"avg_vehicles_per_frame": 11.5, "by_class": {"truck": 2, "bus": 1, "motorcycle": 3, "car": 6}},
         "frames": [{"vehicle_count": 12, "vehicles": [
             {"vehicle_class": "truck"}, {"vehicle_class": "truck"}, {"vehicle_class": "bus"},
             {"vehicle_class": "motorcycle"}, {"vehicle_class": "motorcycle"}, {"vehicle_class": "motorcycle"},
         ] + [{"vehicle_class": "car"}] * 6}]},
        47,
    ),
}


class TestJsParity:
    @pytest.mark.parametrize("name", sorted(PARITY_FIXTURES))
    def test_fixture_matches_js_score(self, name):
        data, expected = PARITY_FIXTURES[name]
        assert calculate_risk_score(data)["score"] == expected


class TestParityRegressions:
    """Cases where the pre-T5.1 Python differed from the real JS calculateRisk."""

    def test_zero_average_fallback_cars(self):
        # JS 6; pre-T5.1 Python gave 4 (avg 0 was not replaced by the current count).
        data = {"summary": {"avg_vehicles_per_frame": 0}, "frames": [{"vehicle_count": 2, "vehicles": []}]}
        assert calculate_risk_score(data)["score"] == 6

    def test_zero_average_fallback_one_truck(self):
        # JS 18; pre-T5.1 Python gave 17.
        data = {"summary": {"avg_vehicles_per_frame": 0},
                "frames": [{"vehicle_count": 1, "vehicles": [{"vehicle_class": "truck"}]}]}
        assert calculate_risk_score(data)["score"] == 18

    def test_intermediate_rounding_one_truck(self):
        # JS 19; pre-T5.1 Python gave 18 (volume 6.5 was rounded to 6 with banker's rounding).
        data = {"summary": {"avg_vehicles_per_frame": 1.625, "by_class": {"truck": 1}},
                "frames": [{"vehicle_count": 1, "vehicles": [{"vehicle_class": "truck"}]}]}
        assert calculate_risk_score(data)["score"] == 19

    def test_no_frames_zero_average_is_zero(self):
        assert calculate_risk_score({"summary": {"avg_vehicles_per_frame": 0}, "frames": []})["score"] == 0

    def test_non_numeric_latest_vehicle_count_raises(self):
        # No silent fallback to the summary average (AGENTS.md §4).
        with pytest.raises(ValueError):
            calculate_risk_score({"summary": {"avg_vehicles_per_frame": 5}, "frames": [{"vehicles": []}]})
