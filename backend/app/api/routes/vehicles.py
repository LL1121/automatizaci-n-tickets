"""Listado de vehículos para operadores de campo."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.models.vehicle import Vehicle, medida_de_consumo
from app.services.plate import format_patente_display

router = APIRouter(prefix="/vehicles", tags=["vehicles"])


@router.get("")
@router.get("/")
def list_vehicles(db: Session = Depends(get_db)) -> list[dict]:
    rows = db.scalars(select(Vehicle).order_by(Vehicle.patente)).all()
    return [
        {
            "id": v.id,
            "patente": format_patente_display(v.patente),
            "capacidad_tanque": v.capacidad_tanque,
            "tipo": v.tipo,
            "modelo": v.modelo,
            "unidad_medida": v.unidad_medida or medida_de_consumo(v.unidad_consumo),
            "alias": v.alias,
        }
        for v in rows
    ]
