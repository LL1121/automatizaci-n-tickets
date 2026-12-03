"""Lógica pura de patentes. Sin imágenes ni base de datos."""

from __future__ import annotations

import pytest

from app.services.plate import (
    classify_plate_match,
    is_valid_ar_patente,
    levenshtein_distance,
    normalize_patente,
)
from app.services.seed_vehicles import fleet_storage_key

FLEET_ITEMS: list[tuple[str, int]] = [
    ("GKD427", 1),
    ("PLH110", 2),
    ("EVF245", 3),
    ("AH715QW", 4),
    ("AG220PF", 5),
    ("EVA71", 6),
    ("AG975ZC", 7),
    ("AC979ML", 8),
    ("SANY-SY215C", 9),
]

_OCR_CASES = [
    ("GKD42O", "GKD427", 1),
    ("PLHll0", "PLH110", 2),
    ("AH7I5QW", "AH715QW", 4),
    ("EVA7I", "EVA71", 6),
]


def test_is_valid_ar_patente() -> None:
    for patente, _vehicle_id in FLEET_ITEMS:
        assert is_valid_ar_patente(patente) is True
    assert is_valid_ar_patente("ABCDEF") is False
    assert is_valid_ar_patente("AB12CD") is False
    assert is_valid_ar_patente("AB123CD") is True


def test_normalize_sany() -> None:
    assert normalize_patente("SANY-SY215C") == "SANYSY215C"
    assert fleet_storage_key("SANY-SY215C") == "SANY-SY215C"


@pytest.mark.parametrize(("patente", "vehicle_id"), FLEET_ITEMS)
def test_exact_match_all_fleet(patente: str, vehicle_id: int) -> None:
    result = classify_plate_match(patente, FLEET_ITEMS, 0.90)
    assert result.status == "exact"
    assert result.matched_vehicle_id == vehicle_id


@pytest.mark.parametrize(("reading", "expected_patente", "vehicle_id"), _OCR_CASES)
def test_fuzzy_ocr_confusions(reading: str, expected_patente: str, vehicle_id: int) -> None:
    result = classify_plate_match(reading, FLEET_ITEMS, 0.75)
    assert result.status == "fuzzy_unique"
    assert result.matched_patente == expected_patente
    assert result.matched_vehicle_id == vehicle_id
    assert result.candidates[0].distance == 1


def test_no_match() -> None:
    result = classify_plate_match("XYZ999", FLEET_ITEMS, 0.90)
    assert result.status == "no_match"


def test_doubt_multiple_candidates() -> None:
    fake_fleet = [("ABCDE", 10), ("ABCDF", 11)]
    result = classify_plate_match("ABCDC", fake_fleet, 0.85)
    assert result.status == "doubt"
    assert len(result.candidates) == 2


def test_doubt_low_confidence_exact() -> None:
    result = classify_plate_match("GKD427", FLEET_ITEMS, 0.50)
    assert result.status == "doubt"


def test_doubt_low_confidence_fuzzy() -> None:
    result = classify_plate_match("GKD42O", FLEET_ITEMS, 0.60)
    assert result.status == "doubt"


def test_no_two_fleet_plates_distance_one() -> None:
    for i, (left, _left_id) in enumerate(FLEET_ITEMS):
        for j, (right, _right_id) in enumerate(FLEET_ITEMS):
            if i < j:
                distance = levenshtein_distance(normalize_patente(left), normalize_patente(right))
                assert distance > 1, f"{left} y {right} están demasiado cerca (distancia <= 1)"


def test_sany_sin_dominio() -> None:
    for reading in ("SINDOM", "SIN DOM", ""):
        result = classify_plate_match(reading, FLEET_ITEMS, 0.90)
        assert result.status == "no_match"
    exact = classify_plate_match("SANY-SY215C", FLEET_ITEMS, 0.80)
    assert exact.status == "exact"
    assert exact.matched_vehicle_id == 9
    without_hyphen = classify_plate_match("SANYSY215C", FLEET_ITEMS, 0.90)
    assert without_hyphen.status == "exact"
    assert without_hyphen.matched_vehicle_id == 9


def test_levenshtein_basic() -> None:
    assert levenshtein_distance("ABC", "ABC") == 0
    assert levenshtein_distance("ABC", "ABD") == 1
    assert levenshtein_distance("ABC", "XBC") == 1
    assert levenshtein_distance("ABCD", "ABC") == 1


def test_missing_confidence_does_not_auto_assign() -> None:
    result = classify_plate_match("GKD427", FLEET_ITEMS, None)
    assert result.status == "doubt"


def test_thresholds_are_inclusive() -> None:
    assert classify_plate_match("GKD427", FLEET_ITEMS, 0.80).status == "exact"
    assert classify_plate_match("GKD427", FLEET_ITEMS, 0.79).status == "doubt"
    assert classify_plate_match("GKD42O", FLEET_ITEMS, 0.70).status == "fuzzy_unique"
    assert classify_plate_match("GKD42O", FLEET_ITEMS, 0.69).status == "doubt"
