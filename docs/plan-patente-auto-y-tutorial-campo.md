# Plan de implementación — Patente automática y tutorial de campo

**Revisado el:** 2026-12-03  
**Estado de `main`:** `c132d0d18254e03d2df526b76d4b0a3bc14ca3be` — confirmado (merge PR #9, "Flota de Malargüe, horómetro y conciliación YPF").  
**Rama de trabajo para el agente de ejecución:** `feat/patente-auto-y-tutorial-campo-a297`  
**Base:** `main` (nunca una rama `feat/*` vieja ya mergeada).

---

## Resumen ejecutivo

Este plan cubre dos features decididas por Lautaro el 2026-12-03:

1. **Patente automática** — el operario ya no elige el vehículo antes de fotografiar; la IA lee la patente del ticket, hace fuzzy match contra la flota de 9 unidades y sólo pide confirmación cuando hay duda.
2. **Tutorial guiado de campo** — spotlight con driver.js, se dispara la primera vez que el operario entra después del login; relanzable desde el header; respeta `prefers-reduced-motion`.

Además se tapa el hueco conocido del panel admin: hoy no se puede reasignar `vehicle_id` en el PATCH.

---

## Supuestos verificados en el código

| Supuesto del prompt | Código real |
|---|---|
| `plate.py` solo hace match exacto | ✓ `patentes_coinciden` = `normalize == normalize`, sin regex ni fuzzy |
| `upload.py` exige `vehicle_id` antes de fotografiar | ✓ campo flow: `vehicle → conductor → camera`; `persistAndTryUpload(vehicleId: number, ...)` no acepta null |
| `auto_assign_vehicle=True` en batch admin | ✓ `ticket_ingest.py` línea 227: match exacto en DB; si no hay match, `vehicle_id=None` sin advertencia |
| Panel admin: patente read-only | ✓ `AdminTicketPanel.tsx` línea 176: `{ticket.patente ?? "—"}` sin input |
| `TicketUpdateBody` no incluye `vehicle_id` | ✓ ni en el modelo Pydantic ni en el PATCH handler |
| `PendingTicketRecord.vehicleId: number` (non-nullable) | ✓ `offline-db.ts` línea 12 |
| No hay tests ni `.github/` ni README | ✓ |
| `confidence_score` guardado pero no usado como umbral | ✓ `ticket_ingest.py` línea 266: se guarda en `Ticket`, nada lo consume |

---

## Orden de pasos

```
1. plate.py — fuzzy matcher, umbrales, tipos
2. plate_matcher.py — integración con DB (consulta flota)
3. ticket_ingest.py — nuevo outcome "plate_doubt", usar matcher
4. upload.py — endpoint extract-preview + manejo plate_doubt
5. admin.py — vehicle_id en TicketUpdateBody y PATCH handler
6. offline-db.ts — vehicleId nullable, nuevos campos (DB v5)
7. upload-ticket.ts — manejo plate_doubt (nueva clase de error)
8. sync-queue.ts — flush con vehicleId null; marcar doubt en IDB
9. FieldApp.tsx — reordenar pasos: conductor antes de camera
10. CameraCapture.tsx — props opcionales para nuevo flujo
11. PlateConfirmStep.tsx — NUEVO componente de confirmación
12. PendingInbox.tsx — CTA "Confirmar patente" para items doubt
13. AdminTicketPanel.tsx + admin-api.ts — selector de vehículo
14. FieldTour.tsx — NUEVO tutorial driver.js
15. FieldApp.tsx (segunda pasada) — hook de tour
16. README.md — NUEVO en la raíz
17. .github/workflows/test.yml — NUEVO CI
18. backend/tests/test_plate.py — tests unitarios (con fixtures en texto, sin imágenes binarias)
```

---

## Paso 1 — `backend/app/services/plate.py` (extender, no reescribir)

### Qué agregar

```python
# Al inicio del archivo, después de los imports actuales

import unicodedata
from dataclasses import dataclass, field
from typing import Literal

# ─── Patentes especiales del padrón ───────────────────────────────────────────
# No pasan por los regex normales; se tratan como claves opacas.
SPECIAL_PLATES: frozenset[str] = frozenset({"EVA71", "SANY-SY215C"})

# ─── Confusiones OCR esperadas en tickets térmicos ───────────────────────────
# Clave = carácter que Gemini puede leer; valor = carácter real más probable.
# El mapa es bidireccional (se aplicará en ambas direcciones al comparar).
_OCR_PAIRS: list[tuple[str, str]] = [
    ("O", "0"), ("I", "1"), ("L", "1"), ("S", "5"),
    ("B", "8"), ("Z", "2"), ("G", "C"), ("M", "N"),
    ("9", "5"),
]

# ─── Umbrales (nombrados para los tests) ─────────────────────────────────────
THRESHOLD_EXACT_AUTO: float = 0.80   # score >= este Y match exacto → asignar en silencio
THRESHOLD_FUZZY_AUTO: float = 0.70   # score >= este Y fuzzy único dist=1 → asignar en silencio

# ─── Tipos de resultado ───────────────────────────────────────────────────────
@dataclass(frozen=True)
class PlateCandidate:
    patente: str           # tal como está en el padrón (con guion para SANY)
    vehicle_id: int
    distance: int          # Levenshtein sobre versión normalizada

@dataclass(frozen=True)
class PlateMatchResult:
    status: Literal["exact", "fuzzy_unique", "doubt", "no_match"]
    matched_patente: str | None = None
    matched_vehicle_id: int | None = None
    candidates: list[PlateCandidate] = field(default_factory=list)
```

### Funciones nuevas

#### `is_valid_ar_patente(raw: str) -> bool`

```python
def is_valid_ar_patente(raw: str) -> bool:
    """
    Valida el formato de una patente argentina.
    Acepta los tres formatos del padrón de Malargüe:
      - Viejo ABC123   (3 letras + 3 dígitos)
      - Mercosur AA000AA (2 letras + 3 dígitos + 2 letras)
      - Especiales literales: EVA71, SANY-SY215C
    """
    n = normalize_patente(raw)
    # La normalización borra el guion de SANY, necesitamos conservarlo para especiales
    raw_up = raw.strip().upper().replace(" ", "")
    if raw_up in SPECIAL_PLATES or n in {normalize_patente(s) for s in SPECIAL_PLATES}:
        return True
    if re.fullmatch(r"[A-Z]{3}\d{3}", n):
        return True
    if re.fullmatch(r"[A-Z]{2}\d{3}[A-Z]{2}", n):
        return True
    return False
```

#### `levenshtein_distance(a: str, b: str) -> int`

Implementación estándar DP O(m·n), solo para cadenas cortas (≤ 10 chars). No dependencia externa.

#### `fuzzy_candidates(raw_norm: str, fleet: list[tuple[str, int]]) -> list[PlateCandidate]`

```
Parametros:
  raw_norm  — normalize_patente(patente_leida_por_gemini)
  fleet     — lista de (normalize_patente(patente_en_db), vehicle_id)
              o ("SANY-SY215C", vehicle_id) para la excavadora

Retorna:
  lista de PlateCandidate con distance <= 1, ordenada por distance ASC
```

Notas:
- Para `SANY-SY215C`, usar también `normalize_patente("SANY-SY215C") = "SANYSY215C"` como clave de comparación.
- Aplicar el mapa de confusiones OCR: antes de calcular distancia, generar variantes (sustituir cada carácter confundible en `raw_norm`) y buscar exact match contra el fleet normalizado. Si hay exact match vía corrección de confusión, reportar como `distance=1`.

#### `classify_plate_match(raw: str, fleet: list[tuple[str, int]], confidence_score: float | None) -> PlateMatchResult`

```
Lógica:
  1. n = normalize_patente(raw) (o clave especial si aplica)
  2. Buscar exact match en fleet → si existe y score >= THRESHOLD_EXACT_AUTO:
       return PlateMatchResult(status="exact", matched_patente=..., matched_vehicle_id=...)
  3. Si exact match pero score < THRESHOLD_EXACT_AUTO:
       return PlateMatchResult(status="doubt", candidates=[PlateCandidate(distance=0, ...)])
  4. fuzzy = fuzzy_candidates(n, fleet)
  5. Si len(fuzzy)==1 y fuzzy[0].distance==1 y score >= THRESHOLD_FUZZY_AUTO:
       return PlateMatchResult(status="fuzzy_unique", matched_patente=..., matched_vehicle_id=...)
  6. Si len(fuzzy)>=2:
       return PlateMatchResult(status="doubt", candidates=fuzzy)
  7. Si len(fuzzy)==1 y score < THRESHOLD_FUZZY_AUTO:
       return PlateMatchResult(status="doubt", candidates=fuzzy)
  8. Si len(fuzzy)==0:
       return PlateMatchResult(status="no_match")
```

La función **no** accede a la DB; recibe `fleet` como lista pura para que sea fácilmente testeable.

---

## Paso 2 — `backend/app/services/plate_matcher.py` (NUEVO)

```python
"""Consulta la flota en DB y delega la clasificación a plate.classify_plate_match."""
from sqlalchemy import select
from sqlalchemy.orm import Session
from app.models.vehicle import Vehicle
from app.services.plate import classify_plate_match, PlateMatchResult, normalize_patente

def match_plate_to_fleet(raw_patente: str, confidence_score: float | None, db: Session) -> PlateMatchResult:
    """
    Lee todas las patentes de la flota desde la DB y clasifica raw_patente.
    La DB siempre tiene exactamente 9 filas (garantizado por ensure_fleet_vehicles al arrancar).
    """
    fleet = [
        (normalize_patente(v.patente) if v.patente != "SANY-SY215C" else "SANY-SY215C", v.id)
        for v in db.scalars(select(Vehicle)).all()
    ]
    return classify_plate_match(raw_patente, fleet, confidence_score)
```

---

## Paso 3 — `backend/app/services/ticket_ingest.py`

### Cambios en `IngestStatus`

```python
IngestStatus = Literal[
    "created", "duplicate", "incomplete", "quota",
    "ai_error", "preprocess_error", "validation_error",
    "plate_doubt",   # ← NUEVO
]
```

### Cambios en `IngestOutcome`

```python
@dataclass(slots=True)
class IngestOutcome:
    status: IngestStatus
    ticket_dict: dict | None = None
    message: str | None = None
    http_status: int = 200
    plate_doubt_data: dict | None = None   # ← NUEVO: solo cuando status=="plate_doubt"
```

Estructura de `plate_doubt_data`:
```json
{
  "patente_leida": "GKD42O",
  "confidence_score": 0.72,
  "candidates": [
    {"vehicle_id": 1, "patente": "GKD427", "distance": 1}
  ]
}
```

### Cambios en `ingest_ticket_image`

En el bloque de auto-assign (líneas ~227-234 del original):

```python
if resolved_vehicle_id is None and auto_assign_vehicle and patente_leida:
    result = match_plate_to_fleet(patente_leida, extracted.confidence_score, db)
    if result.status in ("exact", "fuzzy_unique"):
        resolved_vehicle_id = result.matched_vehicle_id
    elif result.status in ("doubt", "no_match"):
        return IngestOutcome(
            status="plate_doubt",
            http_status=422,
            message=(
                "No se pudo asignar el vehículo automáticamente. "
                "Por favor confirmá la patente."
            ),
            plate_doubt_data={
                "patente_leida": patente_leida,
                "confidence_score": extracted.confidence_score,
                "candidates": [
                    {"vehicle_id": c.vehicle_id, "patente": c.patente, "distance": c.distance}
                    for c in result.candidates
                ],
            },
        )
```

**Importante:** cuando `vehicle_id` llega explícito (`vehicle_id is not None`), el matcher no se llama; se sigue el flujo actual con el enforce/no-enforce de patente.

---

## Paso 4 — `backend/app/api/routes/upload.py`

### Endpoint nuevo: `POST /upload/extract-preview`

```python
@router.post("/upload/extract-preview", status_code=status.HTTP_200_OK)
async def extract_preview(
    file: UploadFile = File(...),
    device_uid: Annotated[str | None, Form()] = None,
    db: Session = Depends(get_db),
) -> dict:
    """
    Extrae la patente del ticket y hace match contra la flota SIN persistir.
    Uso: paso previo en la app de campo para mostrar el vehículo detectado
    antes de que el operario confirme y dispare el upload final.
    """
    _resolve_field_device(db, device_uid)   # auth requerida

    ct = file.content_type
    if ct not in _ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="Tipo no soportado.")

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Archivo vacío.")

    try:
        processed = preprocess_for_vision(raw_bytes)
    except ImagePreprocessError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        extracted = extract_ticket_from_image(processed)
    except AIExtractionIncompleteError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except AIQuotaExceededError as exc:
        raise HTTPException(status_code=429, detail=str(exc)) from exc
    except AIEngineError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    patente_leida = normalize_patente(extracted.patente)
    result = match_plate_to_fleet(patente_leida, extracted.confidence_score, db)

    return {
        "patente_leida": patente_leida,
        "confidence_score": extracted.confidence_score,
        "match_status": result.status,          # "exact"|"fuzzy_unique"|"doubt"|"no_match"
        "vehicle_id": result.matched_vehicle_id,
        "matched_patente": result.matched_patente,
        "candidates": [
            {"vehicle_id": c.vehicle_id, "patente": c.patente, "distance": c.distance}
            for c in result.candidates
        ],
    }
```

### Cambios en `upload_ticket` (el endpoint existente)

Cuando `vehicle_id` es `None` (operario en modo nuevo sin haber elegido vehículo), el backend ya corre `auto_assign_vehicle=True` a través de `ingest_ticket_image`. El nuevo IngestOutcome `"plate_doubt"` requiere una respuesta HTTP específica:

```python
if outcome.status == "plate_doubt" and outcome.plate_doubt_data:
    raise HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        detail={
            "code": "plate_doubt",
            **outcome.plate_doubt_data,
        },
    )
```

Notar que el status code sigue siendo 422, pero el body incluye `"code": "plate_doubt"` para que el cliente pueda distinguirlo de un 422 genérico.

**No cambiar** `enforce_patente_match` para el flujo de campo cuando viene `vehicle_id` explícito (sigue en `True`). Cuando `vehicle_id` es None, `enforce_patente_match=False` y `auto_assign_vehicle=True`.

---

## Paso 5 — `backend/app/api/routes/admin.py`

### `TicketUpdateBody` — agregar `vehicle_id`

```python
class TicketUpdateBody(BaseModel):
    # ... campos existentes sin cambios ...
    vehicle_id: int | None = None   # ← NUEVO; None = no tocar; usar sentinel explícito (ver abajo)
```

**Problema:** `model_dump(exclude_unset=True)` no diferencia "no vino" de "vino explícitamente como null". Para el caso de reasignar a "sin vehículo" se acepta `vehicle_id: null` como "desasignar". Para "no tocar" simplemente no se incluye el campo en el body.

### PATCH handler — bloque para `vehicle_id`

```python
if "vehicle_id" in updates:
    vid = updates["vehicle_id"]
    if vid is None:
        t.vehicle_id = None
    else:
        v = db.get(Vehicle, vid)
        if v is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Vehículo {vid} no existe en el padrón.",
            )
        t.vehicle_id = vid
```

Agregar este bloque ANTES de `sync_km_o_horas_from_kilometraje(t)`.

---

## Paso 6 — `frontend/src/lib/offline-db.ts`

### Cambios en `PendingTicketRecord`

```typescript
export type PlateMatchStatus = "auto" | "confirmed" | "doubt" | "unknown";

export interface PendingTicketRecord {
  id: string;
  vehicleId: number | null;        // ← era `number`; null cuando se guardó offline sin saber el vehículo
  patente: string | null;          // ← era `string`; null cuando no se pudo extraer aún
  imageBuffer: ArrayBuffer;
  mimeType: string;
  createdAt: number;
  status: PendingTicketStatus;
  lastError?: string;
  nextRetryAt?: number;
  lastAttemptAt?: number;
  legajoConductor?: string;
  nombreConductor?: string;
  tipoActividad?: string;
  kmOHoras?: number;
  // ── Nuevos campos (v5) ──
  extractedPatente?: string;        // patente leída por Gemini (puede diferir de la asignada)
  matchStatus?: PlateMatchStatus;   // cómo se resolvió el vehículo
  doubtCandidates?: Array<{
    vehicleId: number;
    patente: string;
    distance: number;
  }>;
}
```

### Incrementar versión

```typescript
const DB_VERSION = 5;  // era 4
```

### Upgrade handler

```typescript
upgrade(db, oldVersion) {
  if (!db.objectStoreNames.contains("pending-tickets")) {
    const store = db.createObjectStore("pending-tickets", { keyPath: "id" });
    store.createIndex("by-created", "createdAt");
  }
  // v3: conductor fields; v4: kmOHoras; v5: extractedPatente, matchStatus, doubtCandidates
  // Sin migración de datos: campos nuevos son opcionales en registros viejos.
  // vehicleId pasa de number a number|null: los registros viejos tienen un número, sigue siendo válido.
}
```

### Actualizar `updatePendingTicket`

Agregar al tipo `patch`:

```typescript
| "vehicleId"
| "extractedPatente"
| "matchStatus"
| "doubtCandidates"
| "patente"
```

---

## Paso 7 — `frontend/src/lib/upload-ticket.ts`

### Nueva clase de error

```typescript
export interface PlateDoubtDetail {
  code: "plate_doubt";
  patente_leida: string;
  confidence_score: number | null;
  candidates: Array<{ vehicle_id: number; patente: string; distance: number }>;
}

export class UploadPlateDoubtError extends Error {
  constructor(readonly detail: PlateDoubtDetail) {
    super("plate_doubt");
    this.name = "UploadPlateDoubtError";
  }
}

export function isPlateDoubtError(e: unknown): e is UploadPlateDoubtError {
  return e instanceof UploadPlateDoubtError;
}
```

### Cambios en `uploadTicketFile`

```typescript
export async function uploadTicketFile(
  file: File,
  vehicleId: number | null,   // ← era `number`
  deviceUid: string,
  conductor?: UploadConductorMeta,
  kmOHoras?: number | null,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append("file", file);
  if (vehicleId != null) form.append("vehicle_id", String(vehicleId));
  form.append("device_uid", deviceUid);
  // ... resto igual ...

  if (!res.ok) {
    let detail = bodyText.slice(0, 500);
    try {
      const j = JSON.parse(bodyText) as { detail?: unknown };
      if (typeof j.detail === "object" && j.detail !== null) {
        const d = j.detail as Record<string, unknown>;
        if (d["code"] === "plate_doubt") {
          throw new UploadPlateDoubtError(d as unknown as PlateDoubtDetail);
        }
      }
      if (typeof j.detail === "string") detail = j.detail;
    } catch (inner) {
      if (inner instanceof UploadPlateDoubtError) throw inner;
    }
    throw new UploadHttpError(`Upload falló (${res.status})`, res.status, detail);
  }
  // ...
}
```

### Nueva función `extractPreview`

```typescript
export type ExtractPreviewResult = {
  patente_leida: string;
  confidence_score: number | null;
  match_status: "exact" | "fuzzy_unique" | "doubt" | "no_match";
  vehicle_id: number | null;
  matched_patente: string | null;
  candidates: Array<{ vehicle_id: number; patente: string; distance: number }>;
};

export async function extractPreview(
  file: File,
  deviceUid: string,
): Promise<ExtractPreviewResult> {
  const form = new FormData();
  form.append("file", file);
  form.append("device_uid", deviceUid);
  const res = await fetch(`${getApiBase()}/upload/extract-preview`, {
    method: "POST",
    body: form,
  });
  const bodyText = await res.text();
  if (!res.ok) {
    const detail = tryParseDetail(bodyText);
    throw new UploadHttpError(`Extract preview falló (${res.status})`, res.status, detail);
  }
  return JSON.parse(bodyText) as ExtractPreviewResult;
}
```

---

## Paso 8 — `frontend/src/lib/sync-queue.ts`

### `persistAndTryUpload` — nueva firma

```typescript
export async function persistAndTryUpload(
  file: File,
  vehicleId: number | null,       // ← era `number`
  patente: string | null,         // ← era `string`
  conductor: UploadConductorMeta,
  kmOHoras?: number | null,
  matchStatus?: PlateMatchStatus, // ← NUEVO; "auto"|"confirmed"|"unknown"
  extractedPatente?: string,       // ← NUEVO
): Promise<{ mode: "synced" } | { mode: "queued"; navigatorOffline: boolean }>
```

Cambios internos:
- El `PendingTicketRecord` se crea con los nuevos campos opcionales.
- Si la llamada a `uploadTicketFile` lanza `UploadPlateDoubtError`:
  ```typescript
  await updatePendingTicket(id, {
    status: "pending",
    matchStatus: "doubt",
    extractedPatente: e.detail.patente_leida,
    doubtCandidates: e.detail.candidates.map(c => ({
      vehicleId: c.vehicle_id, patente: c.patente, distance: c.distance,
    })),
    lastError: "No se pudo identificar el vehículo. Confirmá la patente en Pendientes.",
  });
  return { mode: "queued", navigatorOffline: false };
  ```
  (No borra el registro; queda en Pendientes esperando acción del usuario.)

### `flushPendingTickets`

Agregar a la función `eligible` filter:
```typescript
// No sincronizar automáticamente ítems con duda pendiente
if (row.matchStatus === "doubt") return false;
```

Cuando el item tiene `vehicleId === null` y `matchStatus !== "doubt"`:
- Llamar `uploadTicketFile(file, null, deviceUid, ...)` → el backend intenta auto-assign.
- Si lanza `UploadPlateDoubtError` → actualizar record con `matchStatus: "doubt"` y candidatos; NO incrementar `failed`.
- Si lanza `UploadHttpError` (otro 4xx/5xx) → comportamiento actual.

---

## Paso 9 — `frontend/src/components/FieldApp.tsx` (reordenamiento de pasos)

### Nuevo tipo `Step`

```typescript
type Step = "auth" | "conductor" | "camera" | "plate_confirm" | "feedback" | "pending";
```

El paso `"vehicle"` **desaparece** del flujo feliz. `VehicleSelector` se convierte en fallback dentro de `PlateConfirmStep`.

### Nueva state para plate confirm

```typescript
const [plateResult, setPlateResult] = useState<ExtractPreviewResult | null>(null);
```

### Nuevo flujo de pasos

```
handleAuthDone  → setStep("conductor")
handleConductorDone → setStep("camera")

handleCaptureResult:
  mode "synced" (auto-asignado) → setFeedback synced; setStep("feedback")
  mode "queued" → setFeedback offline; setStep("feedback")
  mode "error" → si es plate_doubt: setPlateResult(result.plateResult); setStep("plate_confirm")
                  si es otro error: setFeedback error; setStep("feedback")
```

### Lógica offline en CameraCapture

`CameraCapture` llama a `persistAndTryUpload(file, null, null, conductor)` sin `vehicle_id`.  
Si la red falla → `mode: "queued"` → feedback offline. Cuando vuelva la red, `useOfflineSync` flush automático.

### Trigger del tutorial

```typescript
useEffect(() => {
  if (step === "conductor" && !localStorage.getItem("fuelops-tour-v1")) {
    // lanzar tour después de un pequeño delay para que el DOM esté montado
    window.setTimeout(() => startFieldTour(), 400);
  }
}, [step]);
```

Botón "Ver tutorial" en el `<header>`:

```tsx
<button onClick={() => startFieldTour()} className="text-xs text-white/80 underline-offset-2 hover:underline">
  Tutorial
</button>
```

---

## Paso 10 — `frontend/src/components/CameraCapture.tsx`

### Cambios en props

```typescript
type Props = {
  conductor: UploadConductorMeta;
  mideHoras?: boolean;      // ← ya no siempre requerido antes de disparar
  onResult: (r: ...) => void;
};
```

`vehicleId` y `patente` se eliminan de las props: el componente ya no los necesita para hacer el upload. Los pasa `null` a `persistAndTryUpload`.

**Horómetro:** sin `mideHoras` conocido a priori (porque no hay vehículo seleccionado), el campo horómetro no se muestra en la cámara. Se pedirá en `PlateConfirmStep` si el vehículo asignado mide en HORAS.

Si el operario está offline y el sync posterior devuelve un vehículo HORAS → el horómetro quedará en `null` para ese ticket (el admin puede corregirlo con el PATCH). **Registrar esto como limitación conocida en el README.**

---

## Paso 11 — `frontend/src/components/PlateConfirmStep.tsx` (NUEVO)

```
Props:
  plateResult: ExtractPreviewResult | null  (puede ser null si no hubo preview — solo candidatos de doubt)
  onConfirm: (vehicleId: number, patente: string, unidadMedida: "KM" | "HORAS", kmOHoras?: number) => void
  onCancel: () => void
  pendingRecordId?: string   (si viene de PendingInbox, para actualizar el record después)
```

Muestra:
1. Chip de patente leída (si hay `plateResult`).
2. Lista de candidatos del fleet (en orden: más probable primero, luego el resto de la flota).
3. Campo horómetro (visible solo si el vehículo seleccionado tiene `unidad_medida === "HORAS"`).
4. Botón "Confirmar y subir" (deshabilitado hasta elegir vehículo).
5. Vínculo "No figura en la lista" → permite omitir y subir sin vehículo (admin resuelve después).

**Vehículos:** se obtienen de `GET /vehicles` (ya existe). La lista se muestra como `<select>` ordenada por alias.

---

## Paso 12 — `frontend/src/components/PendingInbox.tsx`

Para items con `matchStatus === "doubt"`:
- Badge rojo/naranja "Confirmar patente" en lugar del estado normal.
- Botón "Identificar" que abre `PlateConfirmStep` en modal o inline.
- Una vez confirmado: llama `updatePendingTicket(id, { vehicleId, patente, matchStatus: "confirmed" })`, luego reintenta con `retryPendingTicket(id)`.
- El botón "Subir" queda deshabilitado para doubt items (solo se puede subir después de identificar).

---

## Paso 13 — Admin: `AdminTicketPanel.tsx` + `admin-api.ts`

### `admin-api.ts`

Agregar `vehicle_id` al tipo del body de `patchAdminTicket`:

```typescript
vehicle_id?: number | null;   // undefined = no cambiar; null = desasignar; number = asignar
```

### `AdminTicketPanel.tsx`

Debajo del `<p className="font-mono text-field-text">{ticket.patente ?? "—"}</p>` existente:

```tsx
// Selector de reasignación de vehículo (solo cuando vehicle_id está ausente o el admin quiere corregir)
<div className="mt-2">
  <label className="text-xs text-field-muted">Reasignar vehículo</label>
  <select
    value={selectedVehicleId ?? ""}
    onChange={(e) => setSelectedVehicleId(e.target.value ? Number(e.target.value) : null)}
    className="mt-1 block w-full rounded border border-field-border bg-field-surface px-2 py-1 text-sm"
  >
    <option value="">— Sin asignar —</option>
    {vehicles.map((v) => (
      <option key={v.id} value={v.id}>{v.patente} · {v.alias}</option>
    ))}
  </select>
</div>
```

Estado: `const [selectedVehicleId, setSelectedVehicleId] = useState<number | null>(ticket.vehicle_id ?? null)`.  
Los vehículos se obtienen de `GET /admin/vehicles` (ya existe).

En `save()`: si `selectedVehicleId !== ticket.vehicle_id`, incluir `vehicle_id: selectedVehicleId` en el body del PATCH.

---

## Paso 14 — `frontend/src/components/FieldTour.tsx` (NUEVO)

### Dependencia

```bash
npm install driver.js@^1
```

En `frontend/package.json`: agregar `"driver.js": "^1.3.1"` (o la última `^1.x` disponible al momento de ejecutar).

### Archivo

```typescript
"use client";

import { driver } from "driver.js";
import "driver.js/dist/driver.css";
import { useCallback, useRef } from "react";

const TOUR_KEY = "fuelops-tour-v1";

export function useFieldTour() {
  const driverRef = useRef<ReturnType<typeof driver> | null>(null);

  const startTour = useCallback(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      // Versión sin animaciones: solo tooltips posicionados
    }

    const d = driver({
      animate: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      showProgress: true,
      allowClose: true,
      overlayColor: "#0a1628",
      overlayOpacity: 0.75,
      nextBtnText: "Siguiente →",
      prevBtnText: "← Atrás",
      doneBtnText: "Listo",
      onDestroyed: () => {
        localStorage.setItem(TOUR_KEY, "1");
      },
      steps: [
        {
          // Paso 1 — después de autenticarse
          popover: {
            title: "Sistema de combustible",
            description:
              "Esta app te permite registrar cargas de combustible sin conexión. " +
              "Fotografiás el ticket YPF y el sistema lo sube automáticamente.",
          },
        },
        {
          element: "[data-tour='conductor-step']",
          popover: {
            title: "Datos del conductor",
            description: "Ingresá el legajo, nombre y actividad según Circular 08/2026.",
            side: "bottom",
          },
        },
        {
          element: "[data-tour='camera-guide']",
          popover: {
            title: "Marco de encuadre",
            description:
              "Ajustá el ticket dentro del marco. Tomá la foto con buena luz.",
            side: "top",
          },
        },
        {
          element: "[data-tour='capture-btn']",
          popover: {
            title: "Disparador",
            description: "Tocá aquí para fotografiar. El sistema leerá la patente automáticamente.",
            side: "top",
          },
        },
        {
          element: "[data-tour='online-badge']",
          popover: {
            title: "Estado de conexión",
            description:
              "Si aparece 'Sin conexión', el ticket queda guardado en este celular " +
              "y se sube solo cuando hay red.",
            side: "bottom",
          },
        },
        {
          element: "[data-tour='pending-btn']",
          popover: {
            title: "Pendientes",
            description:
              "Acá ves los tickets guardados en el dispositivo. " +
              "Si alguno necesita que confirmes la patente, te lo avisa.",
            side: "bottom",
          },
        },
      ],
    });

    driverRef.current = d;
    d.drive();
  }, []);

  return { startTour };
}

export function isTourSeen(): boolean {
  if (typeof window === "undefined") return true;
  return localStorage.getItem(TOUR_KEY) === "1";
}

export function resetTour(): void {
  if (typeof window !== "undefined") {
    localStorage.removeItem(TOUR_KEY);
  }
}
```

### `data-tour` attributes requeridos en otros componentes

Agregar en los componentes existentes:

| Componente | Elemento | Atributo |
|---|---|---|
| `ConductorStep.tsx` | `<form>` o `<section>` principal | `data-tour="conductor-step"` |
| `CameraCapture.tsx` | El div con el marco guía | `data-tour="camera-guide"` |
| `CameraCapture.tsx` | El botón de captura | `data-tour="capture-btn"` |
| `FieldApp.tsx` | El badge de online/offline | `data-tour="online-badge"` |
| `FieldApp.tsx` | El botón "Pendientes" | `data-tour="pending-btn"` |

---

## Paso 15 — `FieldApp.tsx` (segunda pasada: integración del tour)

```typescript
const { startTour } = useFieldTour();

// Lanzar tour automáticamente en el primer conductor step
useEffect(() => {
  if (step === "conductor" && !isTourSeen()) {
    const t = window.setTimeout(() => startTour(), 400);
    return () => window.clearTimeout(t);
  }
}, [step, startTour]);
```

Botón en el header (junto al badge de conexión):

```tsx
{token ? (
  <button
    type="button"
    onClick={() => { resetTour(); startTour(); }}
    className="text-xs text-white/70 hover:text-white underline-offset-2 hover:underline"
  >
    Tutorial
  </button>
) : null}
```

---

## Paso 16 — `README.md` (raíz del repo)

Crear `/README.md`. Contenido mínimo:

1. **Qué es** — gestión de combustible de Irrigación Malargüe, cruza tickets YPF con la flota.
2. **Stack** — FastAPI + PostgreSQL + Next.js 14 + PWA.
3. **Requisitos locales** — Python 3.11+, Node 20+, PostgreSQL, variables de entorno (ver `.env.example`).
4. **Arrancar el backend** — `cd backend && pip install -r requirements.txt && uvicorn app.main:app --reload`.
5. **Arrancar el frontend** — `cd frontend && npm install && npm run dev`.
6. **Flota oficial** — tabla con las 9 unidades, alias, unidad de medida.
7. **Decisiones de arquitectura** — plate matching (fuzzy + thresholds), offline flow, flujo de duda.
8. **Tests** — `cd backend && pytest tests/` (ver sección Tests más abajo).
9. **Deploy** — referencia a `deploy/` y la URL histórica. No incluir instrucciones detalladas de producción (usan Docker).
10. **Variables de entorno** — listar las claves de `.env.example` sin valores reales.
11. **Convenciones de commits** — Conventional Commits, español o inglés consistente.

---

## Paso 17 — `.github/workflows/test.yml` (NUEVO)

```yaml
name: Tests

on:
  push:
    branches: [main, "feat/**", "fix/**", "docs/**"]
  pull_request:
    branches: [main]

jobs:
  backend-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.11"
          cache: pip
      - name: Install backend deps
        run: |
          cd backend
          pip install -r requirements.txt pytest
      - name: Run unit tests
        run: |
          cd backend
          pytest tests/ -v

  frontend-lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "20"
          cache: npm
          cache-dependency-path: frontend/package-lock.json
      - name: Install frontend deps
        run: cd frontend && npm ci
      - name: Lint
        run: cd frontend && npm run lint
```

Los tests de backend no necesitan DB ni Gemini (son unit tests de `plate.py`). El lint de frontend no necesita `.env`.

---

## Paso 18 — `backend/tests/test_plate.py` (NUEVO) + `backend/tests/__init__.py`

No hay fotos de tickets en el repo. **No crear fixtures binarios**. Los tests son 100% de lógica Python pura.

### `backend/tests/__init__.py`
Archivo vacío.

### `backend/tests/test_plate.py`

La flota de 9 unidades como fixture en memoria:
```python
FLEET_ITEMS: list[tuple[str, int]] = [
    ("GKD427",    1),
    ("PLH110",    2),
    ("EVF245",    3),
    ("AH715QW",   4),
    ("AG220PF",   5),
    ("EVA71",     6),   # clave especial, corta
    ("AG975ZC",   7),
    ("AC979ML",   8),
    ("SANY-SY215C", 9), # clave especial con guion
]
```

Importar `classify_plate_match`, `is_valid_ar_patente`, `normalize_patente`, `levenshtein_distance` desde `app.services.plate`.

#### Grupos de tests

**`test_is_valid_ar_patente`**
- Todas las 9 patentes deben devolver `True`.
- `"ABCDEF"` (6 letras) → `False`.
- `"AB12CD"` (formato CBCB) → `False`.
- `"AB123CD"` (Mercosur válido) → `True`.

**`test_normalize_sany`**
- `normalize_patente("SANY-SY215C")` devuelve `"SANYSY215C"`.
- `fleet_storage_key("SANY-SY215C")` devuelve `"SANY-SY215C"` (preserva guion para match especial).

**`test_exact_match_all_fleet`**
- Para cada patente en `FLEET_ITEMS`, `classify_plate_match(patente, FLEET_ITEMS, 0.90)` debe devolver `status=="exact"` y el `matched_vehicle_id` correcto.

**`test_fuzzy_ocr_confusions`**

| Input de Gemini | Patente real | Distancia esperada |
|---|---|---|
| `"GKD42O"` | `GKD427` | 1 (O → 0) |
| `"PLHll0"` | `PLH110` | 1 (l → 1) |
| `"AH7I5QW"` | `AH715QW` | 1 (I → 1) |
| `"EVA7I"` | `EVA71` | 1 (I → 1) |

Para cada uno: `classify_plate_match(input, FLEET_ITEMS, 0.75)` → `status=="fuzzy_unique"`.

**`test_no_match`**
- `"XYZ999"` no está en la flota ni a distancia 1 → `status=="no_match"`.

**`test_doubt_multiple_candidates`**
- Construir un fleet artificial con dos patentes a distancia 1 de la entrada:
  ```python
  fake_fleet = [("ABCDE", 10), ("ABCDF", 11)]
  result = classify_plate_match("ABCDC", fake_fleet, 0.85)
  assert result.status == "doubt"
  assert len(result.candidates) == 2
  ```

**`test_doubt_low_confidence_exact`**
- Match exacto pero score bajo:
  ```python
  result = classify_plate_match("GKD427", FLEET_ITEMS, 0.50)
  assert result.status == "doubt"
  ```

**`test_doubt_low_confidence_fuzzy`**
- Match fuzzy único pero score bajo:
  ```python
  result = classify_plate_match("GKD42O", FLEET_ITEMS, 0.60)
  assert result.status == "doubt"
  ```

**`test_no_two_fleet_plates_distance_one`**
- Verificar que no hay dos patentes en la flota de Malargüe a distancia Levenshtein ≤ 1 entre sí (evitar ambigüedad estructural):
  ```python
  for i, (a, _) in enumerate(FLEET_ITEMS):
      for j, (b, _) in enumerate(FLEET_ITEMS):
          if i < j:
              assert levenshtein_distance(normalize(a), normalize(b)) > 1, \
                  f"{a} y {b} están demasiado cerca (distancia <= 1)"
  ```
  Si este test falla, significa que el fuzzy match tiene riesgo de falso positivo estructural y los umbrales hay que subir.

**`test_sany_sin_dominio`**
- Input: `"SINDOM"`, `"SIN DOM"`, `""` → todos → `status=="no_match"`.
- Input: `"SANY-SY215C"` con score `>= 0.80` → `status=="exact"`.
- Input: `"SANYSY215C"` (sin guion, Gemini normalizó) → debe reconocerse como match exacto de SANY.

**`test_levenshtein_basic`**
- `levenshtein_distance("ABC", "ABC")` → 0
- `levenshtein_distance("ABC", "ABD")` → 1
- `levenshtein_distance("ABC", "XBC")` → 1
- `levenshtein_distance("ABCD", "ABC")` → 1

---

## Contratos de API

### `POST /upload/extract-preview`

**Request:** `multipart/form-data`
- `file`: imagen JPEG/PNG/WebP del ticket
- `device_uid`: string (≥ 8 chars, dispositivo registrado)

**Response 200:**
```json
{
  "patente_leida": "GKD427",
  "confidence_score": 0.92,
  "match_status": "exact",
  "vehicle_id": 1,
  "matched_patente": "GKD427",
  "candidates": []
}
```

**Response 200 (duda):**
```json
{
  "patente_leida": "GKD42O",
  "confidence_score": 0.72,
  "match_status": "doubt",
  "vehicle_id": null,
  "matched_patente": null,
  "candidates": [
    {"vehicle_id": 1, "patente": "GKD427", "distance": 1}
  ]
}
```

**Errores:** `422` (imagen ilegible), `429` (cuota Gemini), `400` (archivo vacío/tipo incorrecto), `502` (error de API de Google).

---

### `POST /upload` (cambios)

**Request sin vehicle_id (nuevo flujo de campo):**
- `vehicle_id` ausente o no enviado → backend auto-asigna con fuzzy matcher
- `expected_patente` no se envía (el operario no eligió nada)
- `enforce_patente_match = False` cuando `vehicle_id is None`

**Response 201 (auto-asignado):**
```json
{
  "id": 42,
  "vehicle_id": 1,
  "patente_leida": "GKD427",
  ...
}
```

**Response 422 (duda — `plate_doubt`):**
```json
{
  "detail": {
    "code": "plate_doubt",
    "patente_leida": "GKD42O",
    "confidence_score": 0.65,
    "candidates": [
      {"vehicle_id": 1, "patente": "GKD427", "distance": 1}
    ]
  }
}
```

El cliente interpreta `detail.code == "plate_doubt"` como "ticket no guardado; pedir confirmación al usuario".

---

### `PATCH /admin/tickets/{id}` (cambios)

**Request body — nuevo campo:**
```json
{
  "vehicle_id": 3
}
```
O para desasignar:
```json
{
  "vehicle_id": null
}
```

**Comportamiento:**
- `vehicle_id` ausente en el body → no cambia
- `vehicle_id: null` → desasigna el vehículo del ticket
- `vehicle_id: N` → valida que el vehículo `N` exista en la tabla `vehicles`; asigna

**Response 422** si el `vehicle_id` no existe en el padrón.

---

## Umbrales y definición de "duda" (testeable)

| Condición | Resultado |
|---|---|
| `confidence_score >= 0.80` AND match exacto en flota | Auto-assign en silencio |
| `confidence_score >= 0.70` AND fuzzy dist=1 AND único candidato | Auto-assign en silencio |
| Cualquier match exacto con `confidence_score < 0.80` | Duda → pedir confirmación |
| Fuzzy dist=1 y único candidato, `confidence_score < 0.70` | Duda → pedir confirmación |
| Dos o más candidatos a dist ≤ 1 (empate) | Duda → pedir confirmación |
| Sin ningún candidato a dist ≤ 1 | No match → pedir confirmación (selector libre de la flota) |
| `confidence_score is None` | Tratar como `0.5` → duda |
| Patente ilegible / `AIExtractionIncompleteError` | No match → pedir confirmación |
| Patente es SANY/EVA71 sin score | Revisar exact match; si está en flota → auto si score ≥ 0.80 |

**Constantes en `plate.py` (únicas fuente de verdad):**
```python
THRESHOLD_EXACT_AUTO: float = 0.80
THRESHOLD_FUZZY_AUTO: float = 0.70
FUZZY_MAX_DISTANCE: int = 1
```

---

## Estrategia de tests

### Backend (pytest)

```bash
cd backend
pip install pytest   # o pip install -r requirements-dev.txt si se crea ese archivo
pytest tests/ -v
```

**Tests existentes al arrancar la PR:** ninguno.  
**Tests que debe crear el agente de ejecución:** `backend/tests/test_plate.py` (ver Paso 18).  
**No se necesitan imágenes** ni fixtures binarios. Las funciones testeadas son pura lógica de string.

**Dependencias de test:** solo `pytest`. No fixtures de base de datos (los tests de `plate.py` reciben la flota como lista Python). No `httpx.TestClient` en este PR; se puede agregar en un PR futuro.

**Recomendación para un archivo `requirements-dev.txt`:**
```
pytest==8.3.4
```
No agregar pytest a `requirements.txt` para no contaminar la imagen de producción.

### Frontend (eslint / type check)

```bash
cd frontend
npm run lint
npx tsc --noEmit    # opcional, puede agregarse como script "typecheck" en package.json
```

No hay tests de componentes en este PR. Se puede agregar Playwright o Vitest en PRs futuros.

---

## Riesgos

### R1 — Cuota Gemini (429)
**Descripción:** El flujo online hace 2 llamadas a Gemini por ticket (extract-preview + upload). Con 50 cargas/día = 100 llamadas. El plan gratuito permite 1500/día con `gemini-1.5-flash` o 1500/día con `gemini-2.0-flash-lite`.  
**Mitigación existente:** `quota_blocked` status en la cola offline; backoff exponencial.  
**Mitigación adicional:** Si se decide evitar el doble llamado, se puede pasar la `patente_leida` del preview como `expected_patente` al `/upload` y confiar en que Gemini confirmará rápido (el hint reduce el error OCR, y si coincide con `expected_patente` el backend no llama al matcher fuzzy).

### R2 — SANY-SY215C "sin dominio"
**Descripción:** Los tickets YPF de la SANY pueden no tener patente impresa (campo vacío o `"SIN DOM"`).  
**Comportamiento:** `extract_ticket_from_image` lanzará `AIExtractionIncompleteError` si `patente` queda vacío, o devolverá `"SINDOM"` / `"SIN DOM"`. El matcher no encontrará match → `no_match` → el ticket va a Pendientes/duda.  
**Mitigación:** El admin asigna manualmente el vehículo. Se puede agregar en el futuro una regla "si `nro_ticket` está en el rango YPF de SANY, autoasignar"; pero no en este PR.

### R3 — Typo de 1 carácter que pegue a otro vehículo
**Descripción:** Si hay dos patentes en la flota a distancia Levenshtein 1 entre sí, un typo puede autoasignar el vehículo equivocado.  
**Verificación:** El test `test_no_two_fleet_plates_distance_one` lo valida. Si falla, subir `THRESHOLD_FUZZY_AUTO` a `0.80` o aumentar `FUZZY_MAX_DISTANCE` a requierir distancia 0 para autoasignar.  
**Nota:** Con la flota actual (GKD427, PLH110, EVF245, AH715QW, AG220PF, EVA71, AG975ZC, AC979ML, SANY-SY215C), ninguna par debería estar a distancia 1. El test lo confirma.

### R4 — Sync parcial
**Descripción:** Si `/upload` devuelve 500 durante el flush automático, el item queda en `pending` con backoff. No hay pérdida de datos (IDB persiste en el dispositivo).  
**Mitigación:** Comportamiento existente en `statusAfterError`. El item reintenta en la próxima corrida.

### R5 — IDB migration v4→v5
**Descripción:** Registros guardados antes del despliegue tienen `vehicleId: number` (no null). El campo nuevo `extractedPatente` / `matchStatus` no existe en registros viejos.  
**Mitigación:** Todos los campos nuevos son `optional` en TypeScript. Los viejos registros siguen siendo válidos (tienen `vehicleId` como número y no tienen `matchStatus`, lo que es correcto porque el vehículo ya fue elegido manualmente). No hay migración de datos necesaria.

### R6 — Horómetro offline en unidades HORAS
**Descripción:** Si un operario toma un ticket de EVA71 o SANY sin conexión, el horómetro no se pedirá al momento de capturar (porque no sabemos el vehículo).  
**Comportamiento:** El ticket sube al sincronizar con `km_o_horas = null`. El admin lo completa con el PATCH.  
**Limitación a documentar en README.**

---

## Fuera de alcance

- Deploy a producción (`tickets.irrigacionmalargue.net`)
- Privatizar el repo
- Tour del panel admin
- Motor OCR nuevo (Tesseract, PaddleOCR, tesseract.js) como camino principal
- Fixtures de imágenes para tests de visión (dependencia de Lautaro)
- Integración con Pressa/telemetría (separado)
- Tests de integración de API (httpx + DB) — PR futuro

---

## Archivos a crear

| Archivo | Tipo |
|---|---|
| `README.md` | Nuevo |
| `backend/tests/__init__.py` | Nuevo (vacío) |
| `backend/tests/test_plate.py` | Nuevo |
| `backend/requirements-dev.txt` | Nuevo |
| `backend/app/services/plate_matcher.py` | Nuevo |
| `frontend/src/components/PlateConfirmStep.tsx` | Nuevo |
| `frontend/src/components/FieldTour.tsx` | Nuevo |
| `.github/workflows/test.yml` | Nuevo |

## Archivos a modificar

| Archivo | Qué cambia |
|---|---|
| `backend/app/services/plate.py` | Tipos, fuzzy, thresholds, `is_valid_ar_patente` |
| `backend/app/services/ticket_ingest.py` | `IngestStatus`, `IngestOutcome`, uso del matcher |
| `backend/app/api/routes/upload.py` | Endpoint extract-preview; manejo `plate_doubt` |
| `backend/app/api/routes/admin.py` | `vehicle_id` en `TicketUpdateBody` y PATCH handler |
| `frontend/src/lib/offline-db.ts` | `vehicleId: number | null`, campos nuevos, DB v5 |
| `frontend/src/lib/upload-ticket.ts` | `vehicleId` nullable, `UploadPlateDoubtError`, `extractPreview` |
| `frontend/src/lib/sync-queue.ts` | Flush con vehicleId null; marcar doubt |
| `frontend/src/components/FieldApp.tsx` | Reorden pasos; hook tour; step "plate_confirm" |
| `frontend/src/components/CameraCapture.tsx` | Props sin vehicleId/patente requeridos |
| `frontend/src/components/PendingInbox.tsx` | CTA "Identificar" para doubt items |
| `frontend/src/components/admin/AdminTicketPanel.tsx` | Selector de vehículo |
| `frontend/src/lib/admin-api.ts` | `vehicle_id` en tipo de patch |
| `frontend/package.json` | Agregar `driver.js ^1` |
| `frontend/src/components/ConductorStep.tsx` | Atributo `data-tour="conductor-step"` |

## Archivos que NO deben tocarse

| Archivo | Razón |
|---|---|
| `.env` / `.env.*` | Secretos; nunca |
| `backend/app/services/ai_engine.py` | Funciona bien; no reinventar |
| `backend/app/services/image_preprocess.py` | Funciona bien |
| `backend/app/services/seed_vehicles.py` | Solo lectura; fuente de verdad de la flota |
| `backend/app/services/reconciliation.py` | Fuera de scope |
| `backend/app/services/ypf_parser.py` | Fuera de scope |
| `backend/app/core/security.py` | Fuera de scope |
| `frontend/src/components/admin/AdminBatchUpload.tsx` | No se toca el flujo admin batch en este PR |
| `frontend/src/components/VehicleSelector.tsx` | Se reutiliza dentro de PlateConfirmStep sin modificar |
| `docker-compose.yml` / `deploy/` | Fuera de scope |

---

## Criterios de aceptación

| Escenario | Comportamiento esperado |
|---|---|
| Ticket con patente clara, score ≥ 0.80, match exacto | App asigna en silencio; chip informativo no bloqueante; sube sin confirmación del operario |
| Ticket con typo de 1 carácter, score ≥ 0.70, único candidato | App asigna en silencio (fuzzy_unique); chip muestra patente corregida |
| Score < 0.70 o dos candidatos posibles | App muestra `PlateConfirmStep`; operario elige; sube con `vehicle_id` elegido |
| Offline → captura → vuelve la red | Ticket sube automáticamente al detectar conexión; si auto-asigna: 201 OK y se borra de IDB; si duda: se marca en IDB y PendingInbox muestra "Identificar" |
| Sync automático con duda (plate_doubt) | Ítem permanece en Pendientes con estado "Confirmar patente"; NO se tira ni se sube a ciegas |
| Ticket de EVA71 / SANY-SY215C (texto exacto) | Match exacto en la flota; para SANY sin patente impresa → no_match → duda → admin asigna |
| Typo de 1 carácter que podría ser otro vehículo | Test `test_no_two_fleet_plates_distance_one` pasa → no hay ambigüedad; si el test falla → revisar umbrales antes de mergear |
| Admin quiere reasignar vehículo en panel | Selector visible; PATCH con `vehicle_id` → 200 OK con la fila actualizada |
| Primera entrada del operario (después de login) | Tour se lanza automáticamente; overlay oscurece la pantalla; pasos avanzan correctamente |
| `prefers-reduced-motion: reduce` | Tour funciona sin animaciones; tooltips estáticos |
| Botón "Tutorial" en header | Lanza el tour siempre; `localStorage` se resetea para que quede marcado como "ya visto" al terminar |
| Operario cierra el tour a la mitad | `localStorage["fuelops-tour-v1"]` = "1" al cerrar (el tour no vuelve a aparecer solo) |

---

## Commits sugeridos (Conventional Commits)

```
feat(plate): agregar validación regex, fuzzy match y umbrales de confianza
feat(plate-matcher): servicio de match contra flota desde DB
feat(ingest): outcome plate_doubt cuando la patente no se puede asignar
feat(upload): endpoint extract-preview y manejo de plate_doubt en /upload
feat(admin): reasignación de vehicle_id en PATCH de tickets
feat(offline-db): vehicleId nullable y campos de match status (v5)
feat(sync-queue): flujo offline sin vehicle_id; marcar doubt en IDB
feat(field-app): reordenar pasos (conductor antes de camera)
feat(plate-confirm): nuevo componente PlateConfirmStep
feat(pending-inbox): identificar vehículo en items con duda
feat(admin-ticket-panel): selector de vehículo en el panel
feat(tour): componente FieldTour con driver.js
feat(field-app): integrar tour en el header y al hacer login
docs: README raíz con stack, flota y guía de desarrollo
ci: workflow de tests backend y lint frontend
test(plate): tests unitarios de plate.py con las 9 unidades del padrón
```

---

## Dependencias externas del agente de ejecución

- **`driver.js ^1`** (npm) — MIT, disponible en npm.
- **`pytest`** (pip, dev) — no requiere credenciales.
- Ninguna otra dependencia nueva.

## Dependencia humana (Lautaro)

- Fotos de tickets anonimizados para tests de visión (futuros, no en este PR).
- Revisión y aprobación del PR antes del merge y del deploy.
