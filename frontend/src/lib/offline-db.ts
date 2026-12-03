import type { DBSchema, IDBPDatabase } from "idb";
import { openDB } from "idb";

export type PendingTicketStatus =
  | "pending"
  | "uploading"
  | "failed"
  | "quota_blocked";

export type PlateMatchStatus = "auto" | "confirmed" | "doubt" | "unknown";

export interface PlateDoubtCandidate {
  vehicleId: number;
  patente: string;
  distance: number;
}

export interface PendingTicketRecord {
  id: string;
  vehicleId: number | null;
  patente: string | null;
  imageBuffer: ArrayBuffer;
  mimeType: string;
  createdAt: number;
  status: PendingTicketStatus;
  lastError?: string;
  /** No reintentar antes de este timestamp (ms). */
  nextRetryAt?: number;
  lastAttemptAt?: number;
  /** Circular 08 — datos del conductor (opcionales en registros viejos). */
  legajoConductor?: string;
  nombreConductor?: string;
  tipoActividad?: string;
  /** Horómetro cargado a mano. Las fotos viejas no lo tienen. */
  kmOHoras?: number;
  /** Patente leída por la IA. Puede diferir de la patente asignada. */
  extractedPatente?: string;
  /** Cómo se resolvió el vehículo. Los registros viejos no lo tienen. */
  matchStatus?: PlateMatchStatus;
  doubtCandidates?: PlateDoubtCandidate[];
}

interface FuelOpsDB extends DBSchema {
  "pending-tickets": {
    key: string;
    value: PendingTicketRecord;
    indexes: { "by-created": number };
  };
}

const DB_NAME = "fuelops-field";
const DB_VERSION = 5;

export async function openOfflineDB(): Promise<IDBPDatabase<FuelOpsDB>> {
  return openDB<FuelOpsDB>(DB_NAME, DB_VERSION, {
    upgrade(db, oldVersion) {
      if (!db.objectStoreNames.contains("pending-tickets")) {
        const store = db.createObjectStore("pending-tickets", { keyPath: "id" });
        store.createIndex("by-created", "createdAt");
      }
      // v3: conductor. v4: kmOHoras. v5: extractedPatente, matchStatus, doubtCandidates.
      // vehicleId pasa a number | null: los registros viejos tienen un número y siguen siendo válidos.
      void oldVersion;
    },
  });
}

export async function putPendingTicket(record: PendingTicketRecord): Promise<void> {
  const db = await openOfflineDB();
  await db.put("pending-tickets", withoutEmpty(record));
}

export async function deletePendingTicket(id: string): Promise<void> {
  const db = await openOfflineDB();
  await db.delete("pending-tickets", id);
}

export async function getPendingTicket(id: string): Promise<PendingTicketRecord | undefined> {
  const db = await openOfflineDB();
  return db.get("pending-tickets", id);
}

type NullablePatchKeys = "lastError" | "nextRetryAt";

export type PendingTicketPatch = Partial<
  Omit<
    Pick<
      PendingTicketRecord,
      | "status"
      | "lastError"
      | "nextRetryAt"
      | "lastAttemptAt"
      | "patente"
      | "vehicleId"
      | "extractedPatente"
      | "matchStatus"
      | "doubtCandidates"
      | "legajoConductor"
      | "nombreConductor"
      | "tipoActividad"
      | "kmOHoras"
    >,
    NullablePatchKeys
  >
> & {
  lastError?: string | null;
  nextRetryAt?: number | null;
};

function withoutEmpty(record: PendingTicketRecord): PendingTicketRecord {
  const next = { ...record };
  (Object.keys(next) as (keyof PendingTicketRecord)[]).forEach((key) => {
    if (next[key] === undefined) {
      delete next[key];
    }
  });
  return next;
}

export async function updatePendingTicket(id: string, patch: PendingTicketPatch): Promise<void> {
  const db = await openOfflineDB();
  const prev = await db.get("pending-tickets", id);
  if (!prev) return;
  const { lastError, nextRetryAt, ...rest } = patch;
  const merged: PendingTicketRecord = { ...prev, ...rest };
  if (lastError === null) delete merged.lastError;
  else if (lastError !== undefined) merged.lastError = lastError;
  if (nextRetryAt === null) delete merged.nextRetryAt;
  else if (nextRetryAt !== undefined) merged.nextRetryAt = nextRetryAt;
  await db.put("pending-tickets", withoutEmpty(merged));
}

export async function getAllPendingTickets(): Promise<PendingTicketRecord[]> {
  const db = await openOfflineDB();
  const rows = await db.getAll("pending-tickets");
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

/** Tickets visibles en la bandeja (excluye solo los ya subidos — no hay; se borran al subir). */
export async function listInboxTickets(): Promise<PendingTicketRecord[]> {
  return getAllPendingTickets();
}

export async function countPendingTickets(): Promise<number> {
  const rows = await getAllPendingTickets();
  return rows.filter((r) => r.status === "pending" || r.status === "uploading").length;
}

export async function countInboxTickets(): Promise<number> {
  const rows = await getAllPendingTickets();
  return rows.length;
}
