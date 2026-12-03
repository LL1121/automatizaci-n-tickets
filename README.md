# Combustible — Irrigación Malargüe

Cruza los tickets de YPF con la flota de Malargüe. El operario fotografía el comprobante en el celular; la oficina revisa litros, horómetro y la conciliación con el reporte de YPF en Ruta.

## Stack

- API: FastAPI
- Base: PostgreSQL
- App: Next.js 14 (PWA, funciona sin red)

## Requisitos locales

- Python 3.11 o superior
- Node.js 20 o superior
- PostgreSQL
- Un archivo `.env` armado a partir de `.env.example` (no se commitea)

## Arrancar el backend

```bash
cd backend
pip install -r requirements.txt -r requirements-dev.txt
uvicorn app.main:app --reload
```

## Arrancar el frontend

```bash
cd frontend
npm install
npm run dev
```

El navegador llama al API con `NEXT_PUBLIC_API_URL` (en local, `http://localhost:8000`).

## Flota oficial

El arranque deja solo estas 9 unidades (`backend/app/services/seed_vehicles.py`).

| Patente | Alias | Medida |
|---|---|---|
| GKD427 | CAMION RENAULT | KM |
| PLH110 | HILUX 110 J MAQ | KM |
| EVF245 | HILUX 245 DIQUE | KM |
| AH715QW | IVECO CARRETON HI WAY | KM |
| AG220PF | IVECO TECTOR BATEA PF | KM |
| EVA71 | JCB 3CX | HORAS |
| AG975ZC | RANGER ZC | KM |
| AC979ML | S10 ML SUB MALARGUE | KM |
| SANY-SY215C | SANY SY215C M | HORAS |

La SANY no tiene dominio impreso en muchos tickets (`SIN DOM`). Si la lectura no es exactamente `SANY-SY215C`, el sistema no la asigna solo: el operario o el admin eligen la máquina.

## Decisiones de arquitectura

La patente se lee del ticket y se compara con la flota. No hace falta elegir el vehículo antes de la foto.

| Condición | Qué pasa |
|---|---|
| Score ≥ 0,80 y la patente coincide exactamente | Se asigna el vehículo y el ticket se sube. Un chip muestra la patente; no hay que confirmar. |
| Score ≥ 0,70, un solo candidato a distancia 1 (o una confusión típica de OCR) | Igual: se asigna solo y el chip muestra la patente corregida. |
| Score menor, dos candidatos, o sin candidato | Pantalla para confirmar. Si no hay red, el ticket queda en el celular y Pendientes pide Identificar. |
| Sin score de la IA | Se trata como 0,50: siempre hay que confirmar. |

Los umbrales viven en `backend/app/services/plate.py` (`THRESHOLD_EXACT_AUTO`, `THRESHOLD_FUZZY_AUTO`, `FUZZY_MAX_DISTANCE`).

Sin conexión el ticket se guarda en IndexedDB (base local versión 5) y se sube solo al volver la red. Un ítem con patente en duda no se sube a ciegas: queda en Pendientes hasta que el operario elige el vehículo. La carga de oficina por lote no cambia: si no hay match exacto, el ticket se guarda sin vehículo para que el admin lo asigne.

Limitación: en EVA71 y SANY (horas) el horómetro se pide al confirmar el vehículo. Si la foto se tomó sin red y el vehículo se resuelve recién al sincronizar, `km_o_horas` puede quedar vacío. El admin lo completa en el panel.

## Tests

```bash
cd backend
pytest tests/ -v
```

Son tests de texto sobre las 9 patentes. No usan fotos ni Gemini. En el frontend:

```bash
cd frontend
npm run lint
```

## Deploy

La puesta en producción está en `deploy/` (Docker, sin publicar puertos, detrás del proxy). La URL histórica es `https://tickets.irrigacionmalargue.net`. Este repositorio no incluye secretos: las claves van en el `.env` del servidor.

## Variables de entorno

Nombres, sin valores. El detalle está en `.env.example`.

- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`
- `API_PORT`, `FRONTEND_PORT`
- `NEXT_PUBLIC_API_URL`, `CORS_ORIGINS`
- `FUEL_OPS_SEED_VEHICLES`
- `PRESSA_USERNAME`, `PRESSA_PASSWORD`
- `GOOGLE_API_KEY`, `GEMINI_MODEL`
- `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `JWT_SECRET`, `JWT_EXPIRES_MINUTES`
- `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DATABASE_URL`

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), en español o en inglés, pero no mezclados en el mismo mensaje. Un commit por cambio lógico (`feat`, `fix`, `docs`, `ci`, `test`).
