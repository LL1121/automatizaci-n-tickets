import { getOrCreateDeviceUid } from "@/lib/device-id";
import {
  uploadTicketFile,
  humanizeUploadDetail,
  isPermanentUploadFailure,
  isPlateDoubtError,
  isQuotaBlockedError,
  UploadHttpError,
  type PlateDoubtDetail,
  type UploadConductorMeta,
} from "@/lib/upload-ticket";
import { RETRY_BACKOFF_MS } from "@/lib/sync-policy";
import {
  deletePendingTicket,
  getAllPendingTickets,
  putPendingTicket,
  updatePendingTicket,
  type PendingTicketRecord,
  type PendingTicketStatus,
  type PlateDoubtCandidate,
  type PlateMatchStatus,
} from "@/lib/offline-db";

export type FlushResult = {
  uploaded: number;
  failed: number;
  skipped: number;
  errors: string[];
};

export type FlushOptions = {
  /** Solo ítems en pending con nextRetryAt vencido; ignora failed/quota salvo force. */
  manual?: boolean;
  /** Reintentar también failed / quota_blocked (un intento manual). */
  forceIds?: string[];
  /** Máximo de subidas en esta corrida (control de tokens). */
  maxItems?: number;
};

function friendlyError(e: unknown, patente?: string | null): string {
  if (e instanceof UploadHttpError) {
    if (isQuotaBlockedError(e)) {
      return "El servicio de lectura no está disponible ahora. Probá de nuevo más tarde desde Pendientes.";
    }
    return humanizeUploadDetail(e.body || e.message, patente);
  }
  return humanizeUploadDetail(String(e), patente);
}

function statusAfterError(e: unknown, manual: boolean): PendingTicketStatus {
  if (isQuotaBlockedError(e)) return "quota_blocked";
  if (isPermanentUploadFailure(e)) return "failed";
  if (manual) return "pending";
  return "pending";
}

export type PersistResult =
  | { mode: "synced"; patenteAsignada: string | null; patenteLeida: string | null }
  | { mode: "queued"; navigatorOffline: boolean }
  | { mode: "plate_doubt"; pendingId: string; detail: PlateDoubtDetail };

function readTicketPlate(ticket: Record<string, unknown>): {
  patenteAsignada: string | null;
  patenteLeida: string | null;
} {
  const asignada = ticket.patente_asignada;
  const leida = ticket.patente_leida;
  return {
    patenteAsignada: typeof asignada === "string" && asignada ? asignada : null,
    patenteLeida: typeof leida === "string" && leida ? leida : null,
  };
}

function doubtCandidates(detail: PlateDoubtDetail): PlateDoubtCandidate[] {
  return detail.candidates.map((candidate) => ({
    vehicleId: candidate.vehicle_id,
    patente: candidate.patente,
    distance: candidate.distance,
  }));
}

function allowsUnassigned(row: PendingTicketRecord): boolean {
  return row.matchStatus === "confirmed" && row.vehicleId == null;
}

function conductorFromRow(row: PendingTicketRecord): UploadConductorMeta | undefined {
  if (!row.legajoConductor || !row.nombreConductor || !row.tipoActividad) return undefined;
  return {
    legajoConductor: row.legajoConductor,
    nombreConductor: row.nombreConductor,
    tipoActividad: row.tipoActividad,
  };
}

export async function flushPendingTickets(options: FlushOptions = {}): Promise<FlushResult> {
  const { manual = false, forceIds = [], maxItems = manual ? 1 : 0 } = options;
  const errors: string[] = [];
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;

  if (!manual && maxItems === 0) {
    return { uploaded: 0, failed: 0, skipped: 0, errors: [] };
  }

  const now = Date.now();
  const forceSet = new Set(forceIds);
  const rows = await getAllPendingTickets();

  const eligible = rows.filter((row) => {
    if (row.matchStatus === "doubt") return false;
    if (row.status === "uploading") return false;
    if (forceSet.has(row.id)) {
      return row.status === "pending" || row.status === "failed" || row.status === "quota_blocked";
    }
    if (row.status === "quota_blocked" || row.status === "failed") return false;
    if (row.status !== "pending") return false;
    if (row.nextRetryAt != null && row.nextRetryAt > now) return false;
    return true;
  });

  const limit = Math.max(1, maxItems);
  const toProcess = eligible.slice(0, limit);
  skipped = eligible.length - toProcess.length;

  for (const row of toProcess) {
    await updatePendingTicket(row.id, {
      status: "uploading",
      lastAttemptAt: now,
    }).catch(() => undefined);

    const file = new File([row.imageBuffer], `ticket-${row.id}.jpg`, {
      type: row.mimeType || "image/jpeg",
    });

    try {
      await uploadTicketFile(
        file,
        row.vehicleId,
        getOrCreateDeviceUid(),
        conductorFromRow(row),
        row.kmOHoras,
        { allowUnassigned: allowsUnassigned(row) },
      );
      await deletePendingTicket(row.id);
      uploaded += 1;
    } catch (e) {
      if (isPlateDoubtError(e)) {
        await updatePendingTicket(row.id, {
          status: "pending",
          matchStatus: "doubt",
          extractedPatente: e.detail.patente_leida,
          doubtCandidates: doubtCandidates(e.detail),
          lastError: "No se pudo identificar el vehículo. Confirmá la patente en Pendientes.",
          nextRetryAt: null,
        });
        continue;
      }
      failed += 1;
      const msg = friendlyError(e, row.patente);
      errors.push(msg);
      const nextStatus = statusAfterError(e, manual);
      await updatePendingTicket(row.id, {
        status: nextStatus,
        lastError: msg,
        nextRetryAt:
          nextStatus === "pending" && !isQuotaBlockedError(e)
            ? now + RETRY_BACKOFF_MS
            : undefined,
      });
    }
  }

  return { uploaded, failed, skipped, errors };
}

export async function persistAndTryUpload(
  file: File,
  vehicleId: number | null,
  patente: string | null,
  conductor: UploadConductorMeta,
  kmOHoras?: number | null,
  matchStatus?: PlateMatchStatus,
  extractedPatente?: string,
): Promise<PersistResult> {
  const id = crypto.randomUUID();
  const imageBuffer = await file.arrayBuffer();
  const navigatorOffline = typeof navigator !== "undefined" && !navigator.onLine;

  const record: PendingTicketRecord = {
    id,
    vehicleId,
    patente,
    imageBuffer,
    mimeType: file.type || "image/jpeg",
    createdAt: Date.now(),
    status: "pending",
    legajoConductor: conductor.legajoConductor,
    nombreConductor: conductor.nombreConductor,
    tipoActividad: conductor.tipoActividad,
    kmOHoras: kmOHoras != null && Number.isFinite(kmOHoras) ? kmOHoras : undefined,
    matchStatus,
    extractedPatente,
  };

  await putPendingTicket(record);

  if (navigatorOffline) {
    return { mode: "queued", navigatorOffline: true };
  }

  try {
    const ticket = await uploadTicketFile(
      file,
      vehicleId,
      getOrCreateDeviceUid(),
      conductor,
      kmOHoras,
      { allowUnassigned: matchStatus === "confirmed" && vehicleId == null },
    );
    await deletePendingTicket(id);
    return { mode: "synced", ...readTicketPlate(ticket) };
  } catch (e) {
    if (isPlateDoubtError(e)) {
      await updatePendingTicket(id, {
        status: "pending",
        matchStatus: "doubt",
        extractedPatente: e.detail.patente_leida,
        doubtCandidates: doubtCandidates(e.detail),
        lastError: "No se pudo identificar el vehículo. Confirmá la patente en Pendientes.",
        nextRetryAt: null,
      });
      return { mode: "plate_doubt", pendingId: id, detail: e.detail };
    }
    if (isPermanentUploadFailure(e) && !isQuotaBlockedError(e)) {
      await deletePendingTicket(id);
      throw e;
    }
    const nextStatus: PendingTicketStatus = isQuotaBlockedError(e) ? "quota_blocked" : "pending";
    await updatePendingTicket(id, {
      status: nextStatus,
      lastError: friendlyError(e, patente),
      nextRetryAt: nextStatus === "pending" ? Date.now() + RETRY_BACKOFF_MS : null,
    });
    return { mode: "queued", navigatorOffline: false };
  }
}

export async function retryPendingTicket(id: string): Promise<FlushResult> {
  return flushPendingTickets({ manual: true, forceIds: [id], maxItems: 1 });
}

export async function deleteInboxTicket(id: string): Promise<void> {
  await deletePendingTicket(id);
}
