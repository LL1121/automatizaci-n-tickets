"""Consulta la flota en DB y delega la clasificación a plate.classify_plate_match."""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.vehicle import Vehicle
from app.services.plate import PlateMatchResult, classify_plate_match, normalize_patente

_SANY_STORAGE_KEY = "SANY-SY215C"


def match_plate_to_fleet(
    raw_patente: str,
    confidence_score: float | None,
    db: Session,
) -> PlateMatchResult:
    """Lee las patentes de la flota y clasifica la lectura. La flota oficial tiene 9 unidades."""
    fleet = [
        (
            _SANY_STORAGE_KEY if vehicle.patente == _SANY_STORAGE_KEY else normalize_patente(vehicle.patente),
            vehicle.id,
        )
        for vehicle in db.scalars(select(Vehicle)).all()
    ]
    return classify_plate_match(raw_patente, fleet, confidence_score)
