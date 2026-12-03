"""Endpoint de ingesta: imagen → OpenCV → Gemini → persistencia con anti-duplicados."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.models.field_device import FieldDevice
from app.models.vehicle import Vehicle
from app.services.ai_engine import (
    AIEngineError,
    AIExtractionIncompleteError,
    AIQuotaExceededError,
    extract_ticket_from_image,
)
from app.services.image_preprocess import ImagePreprocessError, preprocess_for_vision
from app.services.plate import PlateMatchResult, normalize_patente
from app.services.plate_matcher import match_plate_to_fleet
from app.services.telemetry import refresh_telemetry_quietly
from app.services.ticket_ingest import VEHICLE_NOT_FOUND, ingest_ticket_image

router = APIRouter(tags=["ingest"])

_ALLOWED_CONTENT_TYPES: frozenset[str] = frozenset(
    {
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/jpg",
    }
)


def _resolve_field_device(db: Session, device_uid: str | None) -> FieldDevice:
    uid = (device_uid or "").strip()
    if len(uid) < 8:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="device_uid requerido (identificador del celular). Registrá el operario en la app.",
        )
    device = db.scalar(select(FieldDevice).where(FieldDevice.device_uid == uid))
    if device is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Dispositivo no registrado. Ingresá tu nombre en la pantalla inicial.",
        )
    device.last_seen_at = datetime.now(timezone.utc)
    return device


def _form_flag(value: str | None) -> bool:
    return (value or "").strip().lower() in {"1", "true", "yes", "si", "sí"}


def _candidate_payload(result: PlateMatchResult) -> list[dict[str, int | str]]:
    return [
        {"vehicle_id": candidate.vehicle_id, "patente": candidate.patente, "distance": candidate.distance}
        for candidate in result.candidates
    ]


@router.post("/upload/extract-preview", status_code=status.HTTP_200_OK)
async def extract_preview(
    file: UploadFile = File(...),
    device_uid: Annotated[str | None, Form()] = None,
    db: Session = Depends(get_db),
) -> dict:
    """Extrae la patente y la compara con la flota sin guardar el ticket."""
    _resolve_field_device(db, device_uid)

    if file.content_type not in _ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, detail="Tipo no soportado.")

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Archivo vacío.")

    try:
        processed = preprocess_for_vision(raw_bytes)
    except ImagePreprocessError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    try:
        extracted = extract_ticket_from_image(processed)
    except AIExtractionIncompleteError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    except AIQuotaExceededError as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except AIEngineError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc

    patente_leida = normalize_patente(extracted.patente)
    result = match_plate_to_fleet(patente_leida, extracted.confidence_score, db)
    return {
        "patente_leida": patente_leida,
        "confidence_score": extracted.confidence_score,
        "match_status": result.status,
        "vehicle_id": result.matched_vehicle_id,
        "matched_patente": result.matched_patente,
        "candidates": _candidate_payload(result),
    }


@router.post("/upload", status_code=status.HTTP_201_CREATED)
async def upload_ticket(
    file: UploadFile = File(..., description="Imagen del ticket (JPEG/PNG/WebP)"),
    vehicle_id: Annotated[int | None, Form(description="Vehículo asociado (opcional)")] = None,
    device_uid: Annotated[str | None, Form(description="Identificador del dispositivo de campo")] = None,
    legajo_conductor: Annotated[str | None, Form()] = None,
    nombre_conductor: Annotated[str | None, Form()] = None,
    tipo_actividad: Annotated[str | None, Form()] = None,
    km_o_horas: Annotated[float | None, Form()] = None,
    allow_unassigned: Annotated[str | None, Form()] = None,
    db: Session = Depends(get_db),
) -> dict:
    field_device = _resolve_field_device(db, device_uid)

    resolved_vehicle_id: int | None = vehicle_id
    vehicle_patente: str | None = None
    if resolved_vehicle_id is not None:
        vehicle = db.scalar(select(Vehicle).where(Vehicle.id == resolved_vehicle_id))
        if vehicle is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=VEHICLE_NOT_FOUND,
            )
        vehicle_patente = vehicle.patente

    if km_o_horas is not None and km_o_horas <= 0:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="El horómetro tiene que ser un número mayor a 0.",
        )

    actividad = " ".join((tipo_actividad or "").split())[:160]
    if not (legajo_conductor or "").strip() or not (nombre_conductor or "").strip() or not actividad:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Completá legajo, nombre del conductor y tipo de actividad (Circular 08/2026).",
        )

    ct = file.content_type
    if ct is None or ct not in _ALLOWED_CONTENT_TYPES:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Tipo de archivo no soportado. Usá JPEG, PNG o WebP.",
        )

    raw_bytes = await file.read()
    if len(raw_bytes) == 0:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Archivo vacío.")

    await refresh_telemetry_quietly(db)

    explicit_vehicle = resolved_vehicle_id is not None
    skip_vehicle = _form_flag(allow_unassigned) and not explicit_vehicle
    outcome = ingest_ticket_image(
        raw_bytes,
        db=db,
        operator_name=field_device.nombre,
        field_device_id=field_device.id,
        expected_patente=vehicle_patente,
        enforce_patente_match=explicit_vehicle,
        auto_assign_vehicle=not explicit_vehicle and not skip_vehicle,
        hold_for_confirmation=not explicit_vehicle and not skip_vehicle,
        vehicle_id=resolved_vehicle_id,
        legajo_conductor=legajo_conductor,
        nombre_conductor=nombre_conductor,
        tipo_actividad=actividad,
        km_o_horas=km_o_horas,
    )

    if outcome.status == "plate_doubt" and outcome.plate_doubt_data:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "plate_doubt", **outcome.plate_doubt_data},
        )

    if outcome.status == "created" and outcome.ticket_dict:
        return outcome.ticket_dict

    raise HTTPException(
        status_code=outcome.http_status or status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail=outcome.message or "No se pudo registrar el ticket.",
    )
