"use client";

import { driver } from "driver.js";
import "driver.js/dist/driver.css";
import { useCallback, useRef } from "react";

const TOUR_KEY = "fuelops-tour-v1";
const BLUR_CLASS = "fuelops-tour-blur";

let blurObserver: MutationObserver | null = null;

function syncTourBlur(): void {
  const overlay = document.querySelector(".driver-overlay");
  const path = overlay?.querySelector("path");
  const shape = path?.getAttribute("d");
  if (!overlay || !shape) return;

  let blur = document.querySelector<HTMLElement>(`.${BLUR_CLASS}`);
  if (!blur) {
    blur = document.createElement("div");
    blur.className = BLUR_CLASS;
    blur.setAttribute("aria-hidden", "true");
    document.body.appendChild(blur);
  }

  const viewBox = overlay.getAttribute("viewBox") ?? "0 0 100 100";
  const mask = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" preserveAspectRatio="xMinYMin slice"><path fill="white" fill-rule="evenodd" d="${shape}"/></svg>`;
  const url = `url("data:image/svg+xml,${encodeURIComponent(mask)}")`;
  blur.style.maskImage = url;
  blur.style.setProperty("-webkit-mask-image", url);
}

function watchTourBlur(): void {
  blurObserver?.disconnect();
  const overlay = document.querySelector(".driver-overlay");
  if (!overlay) return;
  blurObserver = new MutationObserver(() => syncTourBlur());
  blurObserver.observe(overlay, { attributes: true, subtree: true, attributeFilter: ["d"] });
  syncTourBlur();
}

function stopTourBlur(): void {
  blurObserver?.disconnect();
  blurObserver = null;
  document.querySelectorAll(`.${BLUR_CLASS}`).forEach((node) => node.remove());
}

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useFieldTour() {
  const driverRef = useRef<ReturnType<typeof driver> | null>(null);

  const startTour = useCallback(() => {
    if (typeof window === "undefined") return;
    driverRef.current?.destroy();
    const reduceMotion = prefersReducedMotion();

    const tour = driver({
      animate: !reduceMotion,
      smoothScroll: !reduceMotion,
      showProgress: true,
      allowClose: true,
      overlayColor: "#0a1628",
      overlayOpacity: 0.75,
      stagePadding: 8,
      stageRadius: 12,
      popoverClass: "fuelops-tour-popover",
      progressText: "{{current}} de {{total}}",
      nextBtnText: "Siguiente",
      prevBtnText: "Atrás",
      doneBtnText: "Listo",
      closeBtnLabel: "Cerrar",
      onHighlighted: () => {
        watchTourBlur();
      },
      onDestroyed: () => {
        stopTourBlur();
        localStorage.setItem(TOUR_KEY, "1");
      },
      steps: [
        {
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
            description: "Ajustá el ticket dentro del marco. Tomá la foto con buena luz.",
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

    driverRef.current = tour;
    tour.drive();
    watchTourBlur();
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
