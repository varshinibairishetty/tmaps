"""
ai-service/risk_calculator.py

Python mirror of the rule-based accident risk calculator (Rt).
Canonical implementation: backend/utils/riskCalculator.js. This mirror reproduces its
arithmetic exactly (T5.1 parity decision):
  - intermediate values are NOT rounded (only the final per-factor details are),
  - all rounding is JS Math.round (half-up), not Python round() (banker's),
  - when summary.avg_vehicles_per_frame is falsy, the current count is used (then 0).

Formulation:
    R_t = min(100, 0.55 * D_t + 0.20 * V_trend + 0.15 * M_t + 0.10 * P_t)
"""

import math
from typing import Dict, Any

# Tier bounds: mirror of backend/config/riskConfig.js TIERS (keep in sync).
# Upper-exclusive: score < 35 Low, < 67 Medium, < 85 High, otherwise Critical.
TIER_MEDIUM_MIN = 35
TIER_HIGH_MIN = 67
TIER_CRITICAL_MIN = 85

K_SAT = 25
W_D = 0.55
W_V = 0.20
W_M = 0.15
W_P = 0.10


def get_risk_category(score: int) -> str:
    """
    Map numerical risk score to 4 standardized categories.
    """
    if score < TIER_MEDIUM_MIN:
        return "Low"
    elif score < TIER_HIGH_MIN:
        return "Medium"
    elif score < TIER_CRITICAL_MIN:
        return "High"
    return "Critical"


def _js_round(x: float) -> int:
    """JavaScript Math.round: nearest integer, ties toward +infinity (half-up)."""
    floor_x = math.floor(x)
    return floor_x + 1 if (x - floor_x) >= 0.5 else floor_x


def _js_truthy(value: Any) -> bool:
    """JavaScript truthiness: null/false/0/NaN/'' are falsy; [] and {} are truthy."""
    if value is None or value is False:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0 and not (isinstance(value, float) and math.isnan(value))
    if isinstance(value, str):
        return value != ""
    return True


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def calculate_risk_score(detection_data: Dict[str, Any]) -> Dict[str, Any]:
    """
    Calculate deterministic rule-based risk score from YOLO detections.
    Mirrors calculateRisk() in backend/utils/riskCalculator.js.
    """
    summary = detection_data.get("summary") or {}
    frames = detection_data.get("frames") or []
    latest_frame = frames[-1] if frames else None

    avg_raw = summary.get("avg_vehicles_per_frame")

    # 1. Current count: latest frame's vehicle_count, else summary average (or 0).
    if latest_frame is not None:
        current_count = latest_frame.get("vehicle_count")
        if not _is_finite_number(current_count):
            raise ValueError("latest frame vehicle_count must be a finite number")
    else:
        current_count = avg_raw if _js_truthy(avg_raw) else 0

    # 2. Density Factor D_t (nominal capacity K_sat = 25)
    density_pct = min(_js_round((current_count / K_SAT) * 100), 100)

    # 3. Volume Trend Factor V_trend (unrounded)
    if _js_truthy(avg_raw):
        avg_count = avg_raw
    elif _js_truthy(current_count):
        avg_count = current_count
    else:
        avg_count = 0
    volume_trend = min(avg_count * 4, 100)

    # 4. Fleet Mix Penalty M_t (trucks, buses, motorcycles)
    n_trucks = 0
    n_buses = 0
    n_motorcycles = 0

    latest_vehicles = latest_frame.get("vehicles") if latest_frame is not None else None
    if latest_frame is not None and _js_truthy(latest_vehicles):
        for v in latest_vehicles:
            cls_name = str(v.get("vehicle_class") or "").lower()
            if cls_name == "truck":
                n_trucks += 1
            elif cls_name == "bus":
                n_buses += 1
            elif cls_name == "motorcycle":
                n_motorcycles += 1
    elif _js_truthy(summary.get("by_class")):
        by_cls = summary.get("by_class")
        n_trucks = by_cls.get("truck") or 0
        n_buses = by_cls.get("bus") or 0
        n_motorcycles = by_cls.get("motorcycle") or 0

    eff_count = current_count if current_count > 0 else 1
    fleet_mix = min(
        ((n_trucks * 2.0 + n_buses * 1.5 + n_motorcycles * 1.2) / eff_count) * 100,
        100,
    )

    # 5. Congestion Penalty P_t (triggers above 70% density, unrounded)
    congestion_penalty = (
        min(((density_pct - 70) / 30) * 100, 100)
        if density_pct >= 70
        else 0
    )

    # 6. Composite Score
    raw_score = (
        (W_D * density_pct)
        + (W_V * volume_trend)
        + (W_M * fleet_mix)
        + (W_P * congestion_penalty)
    )

    score = min(max(_js_round(raw_score), 0), 100)
    category = get_risk_category(score)

    return {
        "score": score,
        "category": category,
        "details": {
            "density_factor": density_pct,
            "volume_trend_factor": _js_round(volume_trend),
            "fleet_mix_penalty": _js_round(fleet_mix),
            "congestion_penalty": _js_round(congestion_penalty),
            "formula": "min(100, 0.55*D + 0.20*V + 0.15*M + 0.10*P)",
            "model_type": "Rule-Based Deterministic Heuristic",
        },
    }


def calculate_frame_risk(frame_data: Dict[str, Any], avg_vehicles: float = None) -> Dict[str, Any]:
    """
    Convenience helper to calculate risk score (Rt) for an individual frame.
    """
    count = frame_data.get("vehicle_count", 0)
    avg_count = avg_vehicles if avg_vehicles is not None else count
    detection_payload = {
        "summary": {"avg_vehicles_per_frame": avg_count},
        "frames": [frame_data],
    }
    return calculate_risk_score(detection_payload)


if __name__ == "__main__":
    test_data = {
        "summary": {"avg_vehicles_per_frame": 15.0, "by_class": {"car": 141, "truck": 8, "bus": 1}},
        "frames": [{"vehicle_count": 16, "vehicles": [{"vehicle_class": "truck"}]}],
    }
    result = calculate_risk_score(test_data)
    print("AI Service Risk Score Test:", result)
