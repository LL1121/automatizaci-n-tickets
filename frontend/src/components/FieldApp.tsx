"use client";

import { useOfflineSync } from "@/hooks/useOfflineSync";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { countInboxTickets, updatePendingTicket } from "@/lib/offline-db";
import { retryPendingTicket } from "@/lib/sync-queue";
import type { PlateDoubtDetail } from "@/lib/upload-ticket";
import { PendingInbox } from "@/components/PendingInbox";
import { useConductorStore } from "@/store/useConductorStore";
import { useSessionStore } from "@/store/useSessionStore";
import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useState } from "react";
import { CameraCapture } from "@/components/CameraCapture";
import { ConductorStep } from "@/components/ConductorStep";
import { isTourSeen, resetTour, useFieldTour } from "@/components/FieldTour";
import { OperatorGate } from "@/components/OperatorGate";
import { PlateConfirmStep } from "@/components/PlateConfirmStep";

type Step = "auth" | "conductor" | "camera" | "plate_confirm" | "feedback" | "pending";

type FeedbackState =
  | { variant: "synced"; patenteAsignada: string | null; patenteLeida: string | null }
  | { variant: "offline"; navigatorOffline: boolean }
  | { variant: "error"; message: string };

type PlateDoubtView = {
  pendingId: string;
  detail: PlateDoubtDetail;
};

const pageTransition = {
  initial: { opacity: 0, x: 28 },
  animate: { opacity: 1, x: 0 },
  exit: { opacity: 0, x: -24 },
  transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] as const },
};

function foldPlate(value: string | null): string {
  return (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function FieldApp() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const token = useSessionStore((s) => s.token);
  const operatorName = useSessionStore((s) => s.operatorName);
  const logout = useSessionStore((s) => s.logout);
  const { startTour } = useFieldTour();

  const online = useOnlineStatus();
  const [step, setStep] = useState<Step>("auth");
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [plateDoubt, setPlateDoubt] = useState<PlateDoubtView | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const savedLegajo = useConductorStore((s) => s.legajo);
  const savedNombre = useConductorStore((s) => s.nombre);
  const setIdentidad = useConductorStore((s) => s.setIdentidad);
  const [actividad, setActividad] = useState("");

  const refreshPending = useCallback(async () => {
    try {
      const n = await countInboxTickets();
      setPendingCount(n);
    } catch {
      setPendingCount(0);
    }
  }, []);

  useEffect(() => {
    void refreshPending();
  }, [refreshPending, step, feedback]);

  const onFlush = useCallback(
    async (result: { uploaded: number; failed: number; errors: string[] }) => {
      await refreshPending();
      if (result.uploaded > 0) {
        setToast(`Sincronizados: ${result.uploaded} ticket(s)`);
        window.setTimeout(() => setToast(null), 4000);
      }
    },
    [refreshPending],
  );

  useOfflineSync(onFlush);

  useEffect(() => {
    if (!token) {
      setStep("auth");
      return;
    }
    setStep((prev) => (prev === "auth" ? "conductor" : prev));
  }, [token]);

  useEffect(() => {
    if (step !== "conductor") return;
    const timer = window.setTimeout(() => {
      if (!isTourSeen()) startTour();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [step, startTour]);

  const handleAuthDone = () => {
    setStep("conductor");
  };

  const handleConductorDone = (data: { legajo: string; nombre: string; actividad: string }) => {
    setIdentidad(data.legajo, data.nombre);
    setActividad(data.actividad);
    setStep("camera");
  };

  const showSynced = (patenteAsignada: string | null, patenteLeida: string | null) => {
    setPlateDoubt(null);
    setFeedback({ variant: "synced", patenteAsignada, patenteLeida });
    setStep("feedback");
    void refreshPending();
  };

  const showFailure = (message: string) => {
    setFeedback({ variant: "error", message });
    setStep("feedback");
    void refreshPending();
  };

  const handleCaptureResult = (
    result:
      | { mode: "synced"; patenteAsignada: string | null; patenteLeida: string | null }
      | { mode: "queued"; navigatorOffline: boolean }
      | { mode: "plate_doubt"; pendingId: string; detail: PlateDoubtDetail }
      | { mode: "error"; message: string; missingVehicle?: boolean },
  ) => {
    switch (result.mode) {
      case "synced":
        showSynced(result.patenteAsignada, result.patenteLeida);
        return;
      case "queued":
        setFeedback({ variant: "offline", navigatorOffline: result.navigatorOffline });
        setStep("feedback");
        void refreshPending();
        return;
      case "plate_doubt":
        setPlateDoubt({ pendingId: result.pendingId, detail: result.detail });
        setStep("plate_confirm");
        void refreshPending();
        return;
      case "error":
        showFailure(result.message);
        return;
      default: {
        const unexpected: never = result;
        showFailure(`No se pudo registrar el ticket (${String(unexpected)}).`);
      }
    }
  };

  const confirmPlate = async (
    vehicleId: number,
    patente: string,
    unidadMedida: "KM" | "HORAS",
    kmOHoras?: number,
  ) => {
    if (!plateDoubt) return;
    await updatePendingTicket(plateDoubt.pendingId, {
      vehicleId,
      patente,
      matchStatus: "confirmed",
      kmOHoras: unidadMedida === "HORAS" ? kmOHoras : undefined,
      lastError: null,
      nextRetryAt: null,
    });
    const uploaded = await retryPendingTicket(plateDoubt.pendingId);
    if (uploaded.uploaded > 0) {
      showSynced(patente, plateDoubt.detail.patente_leida);
      return;
    }
    showFailure(uploaded.errors[0] ?? "No se pudo subir el ticket. Quedó en Pendientes.");
  };

  const skipVehicle = async () => {
    if (!plateDoubt) return;
    await updatePendingTicket(plateDoubt.pendingId, {
      vehicleId: null,
      patente: plateDoubt.detail.patente_leida || null,
      matchStatus: "confirmed",
      lastError: null,
      nextRetryAt: null,
    });
    const uploaded = await retryPendingTicket(plateDoubt.pendingId);
    if (uploaded.uploaded > 0) {
      showSynced(null, null);
      return;
    }
    showFailure(uploaded.errors[0] ?? "No se pudo subir el ticket. Quedó en Pendientes.");
  };

  const screenKey =
    step === "feedback" && feedback ? `feedback-${feedback.variant}` : step;

  if (!mounted) {
    return <div className="min-h-dvh bg-field-bg" aria-busy="true" />;
  }

  const conductorMeta =
    savedLegajo.trim() && savedNombre.trim() && actividad.trim()
      ? {
          legajoConductor: savedLegajo.trim(),
          nombreConductor: savedNombre.trim(),
          tipoActividad: actividad.trim(),
        }
      : null;

  const platePreview = plateDoubt
    ? {
        patente_leida: plateDoubt.detail.patente_leida,
        confidence_score: plateDoubt.detail.confidence_score,
        match_status: "doubt" as const,
        vehicle_id: null,
        matched_patente: null,
        candidates: plateDoubt.detail.candidates,
      }
    : null;

  const leida = feedback?.variant === "synced" ? feedback.patenteLeida : null;
  const asignada = feedback?.variant === "synced" ? feedback.patenteAsignada : null;
  const corrected = Boolean(asignada && leida && foldPlate(asignada) !== foldPlate(leida));

  return (
    <div className="mx-auto flex min-h-dvh max-w-lg flex-col bg-field-surface px-4 pb-8">
      <header className="-mx-4 mb-6 flex items-center justify-between gap-3 border-b-4 border-brand-cyan bg-brand px-4 py-4 text-white">
        <div className="flex items-center gap-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-white p-1">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/irrigacion-malargue.png"
              alt="Irrigación Malargüe"
              className="h-10 w-10 object-contain"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display = "none";
              }}
            />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-white">Fotografía</h1>
            {operatorName ? <p className="text-xs text-white/75">Operario: {operatorName}</p> : null}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 text-right text-xs">
          {token ? (
            <button
              type="button"
              onClick={() => {
                resetTour();
                startTour();
              }}
              className="text-xs text-white/70 underline-offset-2 hover:text-white hover:underline"
            >
              Tutorial
            </button>
          ) : null}
          <span
            data-tour="online-badge"
            className={
              online
                ? "rounded-full bg-brand-cyan px-2.5 py-0.5 font-medium text-white"
                : "rounded-full bg-status-lateBg px-2.5 py-0.5 font-medium text-status-lateText"
            }
          >
            {online ? "En línea" : "Sin conexión"}
          </span>
          {token ? (
            <button
              type="button"
              data-tour="pending-btn"
              onClick={() => setStep("pending")}
              className={`rounded-full px-2 py-0.5 font-medium ${
                pendingCount > 0
                  ? "bg-status-pendingBg text-status-pendingText"
                  : "text-white/80 hover:text-white"
              }`}
            >
              Pendientes{pendingCount > 0 ? `: ${pendingCount}` : ""}
            </button>
          ) : null}
        </div>
      </header>

      {toast ? (
        <div className="mb-4 rounded-xl border border-brand-cyan/30 bg-brand-light px-4 py-3 text-sm text-brand">
          {toast}
        </div>
      ) : null}

      <AnimatePresence mode="wait">
        {step === "auth" ? (
          <div key="auth" {...pageTransition} className="flex flex-1 flex-col">
            <OperatorGate onSuccess={handleAuthDone} />
          </div>
        ) : null}

        {step === "conductor" ? (
          <motion.div key="conductor" {...pageTransition} className="flex flex-1 flex-col">
            <ConductorStep
              legajo={savedLegajo}
              nombre={savedNombre}
              initialActividad={actividad}
              onContinue={handleConductorDone}
              onBack={() => {
                logout();
                setActividad("");
                setStep("auth");
              }}
            />
          </motion.div>
        ) : null}

        {step === "camera" && conductorMeta ? (
          <motion.div key="camera" {...pageTransition} className="flex min-h-0 flex-1 flex-col">
            <div className="mb-3 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-field-surface px-4 py-2.5 text-sm ring-1 ring-field-border">
              <span className="text-xs text-field-muted">
                {conductorMeta.nombreConductor} · Legajo {conductorMeta.legajoConductor}
                {conductorMeta.tipoActividad ? ` · ${conductorMeta.tipoActividad}` : ""}
              </span>
              <button
                type="button"
                onClick={() => setStep("conductor")}
                className="text-field-accent underline-offset-2 hover:underline"
              >
                Editar
              </button>
            </div>
            <CameraCapture conductor={conductorMeta} onResult={handleCaptureResult} />
          </motion.div>
        ) : null}

        {step === "plate_confirm" && plateDoubt ? (
          <motion.div key="plate_confirm" {...pageTransition} className="flex flex-1 flex-col">
            <PlateConfirmStep
              plateResult={platePreview}
              onConfirm={confirmPlate}
              onUnassigned={() => skipVehicle()}
              onCancel={() => setStep("camera")}
            />
          </motion.div>
        ) : null}

        {step === "feedback" && feedback ? (
          <div key={screenKey} {...pageTransition} className="flex flex-1 flex-col justify-center gap-6">
            {feedback.variant === "synced" ? (
              <div className="card p-6 text-center">
                <p className="text-sm font-medium text-status-verifiedText">Ticket registrado</p>
                <p className="mt-2 text-sm text-field-muted">El servidor procesó y guardó el comprobante.</p>
                {asignada || leida ? (
                  <p className="mt-3 inline-flex rounded-full bg-brand-light px-3 py-1 text-xs font-medium text-brand">
                    {corrected ? `Patente corregida: ${asignada}` : `Patente ${asignada ?? leida}`}
                  </p>
                ) : (
                  <p className="mt-3 inline-flex rounded-full bg-brand-light px-3 py-1 text-xs font-medium text-brand">
                    Sin vehículo asignado
                  </p>
                )}
              </div>
            ) : null}
            {feedback.variant === "offline" ? (
              <div className="card border-status-pendingBg bg-status-pendingBg p-6 text-center">
                <p className="text-sm font-medium text-status-pendingText">Guardado en este dispositivo</p>
                <p className="mt-2 text-sm text-field-muted">
                  {feedback.navigatorOffline
                    ? "No hay red ahora. El ticket se sube solo cuando vuelva la conexión. Si la patente queda en duda, lo vas a ver en Pendientes."
                    : "Quedó en Pendientes. Se reintenta al volver la conexión, o podés subirlo desde ahí."}
                </p>
              </div>
            ) : null}
            {feedback.variant === "error" ? (
              <div className="card border-red-200 bg-red-50 p-6 text-center">
                <p className="text-sm font-medium text-red-800">No se pudo registrar</p>
                <p className="mt-2 whitespace-pre-wrap text-sm text-field-muted">{feedback.message}</p>
              </div>
            ) : null}
            <div className="flex flex-col gap-3">
              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setStep("pending");
                }}
                className="min-h-touch w-full rounded-2xl border border-field-border py-4 text-base font-semibold text-field-accent"
              >
                Ver pendientes
              </button>
              <button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  setStep("conductor");
                }}
                className="btn-primary min-h-touch w-full py-4 text-base"
              >
                Otra captura
              </button>
            </div>
          </div>
        ) : null}

        {step === "pending" ? (
          <div key="pending" {...pageTransition} className="flex flex-1 flex-col">
            <PendingInbox
              onBack={() => setStep(conductorMeta ? "camera" : "conductor")}
              onChanged={() => void refreshPending()}
            />
          </div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
