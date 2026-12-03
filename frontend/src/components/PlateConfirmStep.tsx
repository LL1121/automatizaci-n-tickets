"use client";

import { getApiBase } from "@/lib/api";
import type { ExtractPreviewResult } from "@/lib/upload-ticket";
import { useEffect, useMemo, useState } from "react";

type FleetVehicle = {
  id: number;
  patente: string;
  alias: string | null;
  unidad_medida?: string | null;
};

type UnidadMedida = "KM" | "HORAS";

type VehicleOption = {
  id: number;
  patente: string;
  alias: string;
  unidad: UnidadMedida;
  distance: number | null;
};

type Props = {
  plateResult: ExtractPreviewResult | null;
  onConfirm: (
    vehicleId: number,
    patente: string,
    unidadMedida: UnidadMedida,
    kmOHoras?: number,
  ) => void | Promise<void>;
  onUnassigned: () => void | Promise<void>;
  onCancel: () => void;
};

function asUnidad(value: string | null | undefined): UnidadMedida {
  return value === "HORAS" ? "HORAS" : "KM";
}

function lecturaHorometro(raw: string): number | undefined {
  const n = Number(raw.trim().replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n;
}

function optionLabel(option: VehicleOption): string {
  return option.alias ? `${option.patente} · ${option.alias}` : option.patente;
}

export function PlateConfirmStep({ plateResult, onConfirm, onUnassigned, onCancel }: Props) {
  const [fleet, setFleet] = useState<FleetVehicle[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [horometro, setHorometro] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${getApiBase()}/vehicles`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as FleetVehicle[];
        if (!cancelled) setFleet(Array.isArray(data) ? data : []);
      } catch {
        if (!cancelled) setLoadError("No se pudo cargar el resto de la flota. Igual podés elegir una coincidencia.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const { suggested, rest } = useMemo(() => {
    const byId = new Map(fleet.map((vehicle) => [vehicle.id, vehicle]));
    const ranked = [...(plateResult?.candidates ?? [])].sort(
      (a, b) => a.distance - b.distance || a.vehicle_id - b.vehicle_id,
    );
    const suggestedIds = new Set<number>();
    const suggestedOptions: VehicleOption[] = ranked.map((candidate) => {
      suggestedIds.add(candidate.vehicle_id);
      const vehicle = byId.get(candidate.vehicle_id);
      return {
        id: candidate.vehicle_id,
        patente: vehicle?.patente ?? candidate.patente,
        alias: vehicle?.alias ?? "",
        unidad: asUnidad(vehicle?.unidad_medida),
        distance: candidate.distance,
      };
    });
    const restOptions = fleet
      .filter((vehicle) => !suggestedIds.has(vehicle.id))
      .map((vehicle) => ({
        id: vehicle.id,
        patente: vehicle.patente,
        alias: vehicle.alias ?? "",
        unidad: asUnidad(vehicle.unidad_medida),
        distance: null,
      }))
      .sort((a, b) => (a.alias || a.patente).localeCompare(b.alias || b.patente, "es"));
    return { suggested: suggestedOptions, rest: restOptions };
  }, [fleet, plateResult]);

  const selected = [...suggested, ...rest].find((option) => option.id === selectedId) ?? null;
  const horas = selected?.unidad === "HORAS" ? lecturaHorometro(horometro) : undefined;

  const run = async (action: () => void | Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo subir el ticket.");
      setBusy(false);
    }
  };

  return (
    <section className="card flex flex-1 flex-col gap-4 p-5">
      <div>
        <h2 className="text-lg font-semibold text-brand">Confirmá la patente</h2>
        <p className="mt-1 text-sm text-field-muted">
          La lectura no alcanza para asignar el vehículo sola. Elegí la unidad del ticket.
        </p>
      </div>

      {plateResult?.patente_leida ? (
        <p className="inline-flex w-fit rounded-full bg-brand-light px-3 py-1 font-mono text-sm text-brand">
          Leímos {plateResult.patente_leida}
        </p>
      ) : null}

      <label className="block text-sm">
        <span className="text-field-muted">Vehículo</span>
        <select
          value={selectedId ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            setSelectedId(value ? Number(value) : null);
          }}
          className="input-field mt-1"
        >
          <option value="">Elegí una unidad</option>
          {suggested.length > 0 ? (
            <optgroup label="Coincidencias">
              {suggested.map((option) => (
                <option key={option.id} value={option.id}>
                  {optionLabel(option)}
                </option>
              ))}
            </optgroup>
          ) : null}
          {rest.length > 0 ? (
            <optgroup label="Resto de la flota">
              {rest.map((option) => (
                <option key={option.id} value={option.id}>
                  {optionLabel(option)}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
      </label>

      {selected?.unidad === "HORAS" ? (
        <label className="block text-sm">
          <span className="text-field-muted">Horas de motor (Horómetro)</span>
          <input
            inputMode="decimal"
            value={horometro}
            onChange={(event) => setHorometro(event.target.value)}
            placeholder="Horas de motor (Horómetro)"
            className="input-field mt-1"
          />
        </label>
      ) : null}

      {loadError ? <p className="text-sm text-field-muted">{loadError}</p> : null}
      {error ? <p className="text-sm text-field-danger">{error}</p> : null}

      <div className="mt-auto flex flex-col gap-3">
        <button
          type="button"
          disabled={busy || selected == null}
          onClick={() => {
            if (!selected) return;
            void run(() => onConfirm(selected.id, selected.patente, selected.unidad, horas));
          }}
          className="btn-primary min-h-touch w-full py-4 text-base disabled:opacity-50"
        >
          {busy ? "Subiendo…" : "Confirmar y subir"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(onUnassigned)}
          className="text-sm text-field-accent underline-offset-2 hover:underline disabled:opacity-50"
        >
          No figura en la lista
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="btn-secondary w-full">
          Volver
        </button>
      </div>
    </section>
  );
}
