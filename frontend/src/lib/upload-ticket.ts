import { getApiBase } from "@/lib/api";
import { QUOTA_BLOCKED_STATUSES } from "@/lib/sync-policy";

export class UploadHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "UploadHttpError";
  }
}

const MISSING_VEHICLE =
  /veh[ií]culo_id|vehicle_id|no corresponde a un veh[ií]culo|no existe la columna|column ["']?veh|no encontramos la patente/i;

export function isMissingVehicleDetail(detail: string): boolean {
  return MISSING_VEHICLE.test(detail);
}

/** Traduce el error técnico de vehículo a un aviso de patente para el conductor. */
export function humanizeUploadDetail(detail: string, patente?: string | null): string {
  const text = detail.trim();
  if (!isMissingVehicleDetail(text)) return text;
  const plate = patente?.trim();
  if (plate) {
    return `No encontramos la patente ${plate}. Volvé a elegir el vehículo en la lista.`;
  }
  return "No encontramos la patente de ese vehículo. Volvé a elegirla en la lista.";
}

export function isQuotaBlockedError(error: unknown): boolean {
  return error instanceof UploadHttpError && QUOTA_BLOCKED_STATUSES.has(error.status);
}

/**
 * Fallo definitivo del cliente (no reintentar en cola automática).
 * 429 = cuota Gemini: nunca en bucle automático.
 */
export function isPermanentUploadFailure(error: unknown): boolean {
  if (!(error instanceof UploadHttpError)) return false;
  const s = error.status;
  if (isQuotaBlockedError(error)) return true;
  if (s >= 500) return false;
  if (s === 408) return false;
  return s >= 400;
}

export type UploadConductorMeta = {
  legajoConductor: string;
  nombreConductor: string;
  tipoActividad: string;
};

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

export function isPlateDoubtError(error: unknown): error is UploadPlateDoubtError {
  return error instanceof UploadPlateDoubtError;
}

export type ExtractPreviewResult = {
  patente_leida: string;
  confidence_score: number | null;
  match_status: "exact" | "fuzzy_unique" | "doubt" | "no_match";
  vehicle_id: number | null;
  matched_patente: string | null;
  candidates: Array<{ vehicle_id: number; patente: string; distance: number }>;
};

export type UploadTicketOptions = {
  /** El operario confirmó que el ticket no corresponde a ninguna unidad. */
  allowUnassigned?: boolean;
};

function tryParseDetail(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { detail?: unknown };
    if (typeof parsed.detail === "string") return parsed.detail;
    if (parsed.detail && typeof parsed.detail === "object") {
      return JSON.stringify(parsed.detail).slice(0, 500);
    }
  } catch {
    /* cuerpo plano */
  }
  return bodyText.slice(0, 500);
}

function readPlateDoubt(bodyText: string): PlateDoubtDetail | null {
  try {
    const parsed = JSON.parse(bodyText) as { detail?: unknown };
    const detail = parsed.detail;
    if (!detail || typeof detail !== "object") return null;
    const record = detail as Record<string, unknown>;
    if (record.code !== "plate_doubt" || typeof record.patente_leida !== "string") return null;
    const candidates = Array.isArray(record.candidates) ? record.candidates : [];
    return {
      code: "plate_doubt",
      patente_leida: record.patente_leida,
      confidence_score: typeof record.confidence_score === "number" ? record.confidence_score : null,
      candidates: candidates.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        if (typeof row.vehicle_id !== "number" || typeof row.patente !== "string") return [];
        const distance = typeof row.distance === "number" ? row.distance : 0;
        return [{ vehicle_id: row.vehicle_id, patente: row.patente, distance }];
      }),
    };
  } catch {
    return null;
  }
}

export async function uploadTicketFile(
  file: File,
  vehicleId: number | null,
  deviceUid: string,
  conductor?: UploadConductorMeta,
  kmOHoras?: number | null,
  options?: UploadTicketOptions,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append("file", file);
  if (vehicleId != null) form.append("vehicle_id", String(vehicleId));
  if (options?.allowUnassigned) form.append("allow_unassigned", "true");
  form.append("device_uid", deviceUid);
  if (conductor) {
    form.append("legajo_conductor", conductor.legajoConductor);
    form.append("nombre_conductor", conductor.nombreConductor);
    form.append("tipo_actividad", conductor.tipoActividad);
  }
  if (kmOHoras != null && Number.isFinite(kmOHoras)) {
    form.append("km_o_horas", String(kmOHoras));
  }

  const res = await fetch(`${getApiBase()}/upload`, {
    method: "POST",
    body: form,
  });

  const bodyText = await res.text();
  if (!res.ok) {
    const doubt = readPlateDoubt(bodyText);
    if (doubt) throw new UploadPlateDoubtError(doubt);
    throw new UploadHttpError(`Upload falló (${res.status})`, res.status, tryParseDetail(bodyText));
  }

  try {
    return JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    throw new UploadHttpError("Respuesta no JSON", res.status, bodyText);
  }
}

export async function extractPreview(file: File, deviceUid: string): Promise<ExtractPreviewResult> {
  const form = new FormData();
  form.append("file", file);
  form.append("device_uid", deviceUid);
  const res = await fetch(`${getApiBase()}/upload/extract-preview`, {
    method: "POST",
    body: form,
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new UploadHttpError(`Extract preview falló (${res.status})`, res.status, tryParseDetail(bodyText));
  }
  return JSON.parse(bodyText) as ExtractPreviewResult;
}
