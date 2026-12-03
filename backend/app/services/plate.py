"""Normalización, validación y fuzzy match de patentes argentinas."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Literal


def normalize_patente(raw: str) -> str:
    """Solo letras y dígitos en mayúsculas (sin espacios, guiones ni acentos)."""
    folded = unicodedata.normalize("NFKD", raw.strip())
    without_marks = "".join(ch for ch in folded if not unicodedata.combining(ch))
    return re.sub(r"[^A-Z0-9]", "", without_marks.upper())


# Patentes del padrón que no entran en los regex viejo/Mercosur.
SPECIAL_PLATES: frozenset[str] = frozenset({"EVA71", "SANY-SY215C"})

# Carácter que Gemini puede leer → carácter real más probable. La comparación es bidireccional.
_OCR_PAIRS: list[tuple[str, str]] = [
    ("O", "0"),
    ("I", "1"),
    ("L", "1"),
    ("S", "5"),
    ("B", "8"),
    ("Z", "2"),
    ("G", "C"),
    ("M", "N"),
    ("9", "5"),
]

# Única fuente de verdad de cuándo asignar sin preguntar.
THRESHOLD_EXACT_AUTO: float = 0.80
THRESHOLD_FUZZY_AUTO: float = 0.70
FUZZY_MAX_DISTANCE: int = 1

# Sin score de la IA no hay confianza para asignar en silencio.
_MISSING_CONFIDENCE: float = 0.5

PlateMatchStatus = Literal["exact", "fuzzy_unique", "doubt", "no_match"]


@dataclass(frozen=True)
class PlateCandidate:
    patente: str
    vehicle_id: int
    distance: int


@dataclass(frozen=True)
class PlateMatchResult:
    status: PlateMatchStatus
    matched_patente: str | None = None
    matched_vehicle_id: int | None = None
    candidates: list[PlateCandidate] = field(default_factory=list)


def format_patente_display(raw: str | None) -> str:
    """Mercosur AA000AA → AA-000-AA. Solo para mostrar; la base queda sin guiones."""
    if not raw:
        return ""
    n = normalize_patente(raw)
    if re.fullmatch(r"[A-Z]{2}\d{3}[A-Z]{2}", n):
        return f"{n[:2]}-{n[2:5]}-{n[5:]}"
    if re.fullmatch(r"[A-Z]{3}\d{3}", n):
        return f"{n[:3]} {n[3:]}"
    raw_up = raw.strip().upper()
    if "-" in raw_up:
        return raw_up
    return n


def patentes_coinciden(a: str, b: str) -> bool:
    na, nb = normalize_patente(a), normalize_patente(b)
    if not na or not nb:
        return False
    return na == nb


def is_valid_ar_patente(raw: str) -> bool:
    """Formatos del padrón de Malargüe: ABC123, AA000AA, o las claves EVA71 y SANY-SY215C."""
    n = normalize_patente(raw)
    raw_up = raw.strip().upper().replace(" ", "")
    specials_norm = {normalize_patente(item) for item in SPECIAL_PLATES}
    if raw_up in SPECIAL_PLATES or n in specials_norm:
        return True
    if re.fullmatch(r"[A-Z]{3}\d{3}", n):
        return True
    if re.fullmatch(r"[A-Z]{2}\d{3}[A-Z]{2}", n):
        return True
    return False


def levenshtein_distance(a: str, b: str) -> int:
    """Distancia de edición. Pensada para patentes cortas (≤ 10 caracteres)."""
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    previous = list(range(len(b) + 1))
    for i, left in enumerate(a, start=1):
        current = [i]
        for j, right in enumerate(b, start=1):
            insert_cost = current[j - 1] + 1
            delete_cost = previous[j] + 1
            replace_cost = previous[j - 1] + (left != right)
            current.append(min(insert_cost, delete_cost, replace_cost))
        previous = current
    return previous[-1]


def _confusion_options(char: str) -> tuple[str, ...]:
    options = {char}
    for left, right in _OCR_PAIRS:
        if char == left:
            options.add(right)
        elif char == right:
            options.add(left)
    return tuple(sorted(options))


_MAX_OCR_VARIANTS = 4096


def _ocr_variants(raw_norm: str) -> set[str]:
    """Lecturas equivalentes por confusiones OCR. Si explotan, se compara solo la original."""
    variants = {""}
    for char in raw_norm:
        options = _confusion_options(char)
        if len(variants) * len(options) > _MAX_OCR_VARIANTS:
            return {raw_norm}
        variants = {prefix + option for prefix in variants for option in options}
    return variants


def _compare_key(stored: str) -> str:
    return normalize_patente(stored)


def fuzzy_candidates(raw_norm: str, fleet: list[tuple[str, int]]) -> list[PlateCandidate]:
    """Candidatos de la flota a distancia ≤ FUZZY_MAX_DISTANCE. Una corrección OCR exacta vale distancia 1."""
    if not raw_norm:
        return []
    variants = _ocr_variants(raw_norm)
    found: list[PlateCandidate] = []
    for patente, vehicle_id in fleet:
        fleet_key = _compare_key(patente)
        if not fleet_key:
            continue
        if raw_norm == fleet_key:
            distance = 0
        elif fleet_key in variants:
            distance = 1
        else:
            distance = levenshtein_distance(raw_norm, fleet_key)
        if distance <= FUZZY_MAX_DISTANCE:
            found.append(PlateCandidate(patente=patente, vehicle_id=vehicle_id, distance=distance))
    found.sort(key=lambda candidate: (candidate.distance, candidate.vehicle_id))
    return found


def _effective_confidence(confidence_score: float | None) -> float:
    if confidence_score is None:
        return _MISSING_CONFIDENCE
    return confidence_score


def classify_plate_match(
    raw: str,
    fleet: list[tuple[str, int]],
    confidence_score: float | None,
) -> PlateMatchResult:
    """Clasifica una lectura contra la flota. No toca la base: `fleet` es (patente, vehicle_id)."""
    score = _effective_confidence(confidence_score)
    ranked = fuzzy_candidates(normalize_patente(raw), fleet)
    exact = [candidate for candidate in ranked if candidate.distance == 0]
    if len(exact) == 1:
        chosen = exact[0]
        if score >= THRESHOLD_EXACT_AUTO:
            return PlateMatchResult(
                status="exact",
                matched_patente=chosen.patente,
                matched_vehicle_id=chosen.vehicle_id,
            )
        return PlateMatchResult(status="doubt", candidates=exact)
    if len(exact) > 1:
        return PlateMatchResult(status="doubt", candidates=exact)

    near = [candidate for candidate in ranked if candidate.distance > 0]
    if len(near) == 1 and near[0].distance == 1 and score >= THRESHOLD_FUZZY_AUTO:
        chosen = near[0]
        return PlateMatchResult(
            status="fuzzy_unique",
            matched_patente=chosen.patente,
            matched_vehicle_id=chosen.vehicle_id,
            candidates=near,
        )
    if len(near) >= 2:
        return PlateMatchResult(status="doubt", candidates=near)
    if len(near) == 1 and score < THRESHOLD_FUZZY_AUTO:
        return PlateMatchResult(status="doubt", candidates=near)
    if len(near) == 0:
        return PlateMatchResult(status="no_match")
    return PlateMatchResult(status="doubt", candidates=near)
