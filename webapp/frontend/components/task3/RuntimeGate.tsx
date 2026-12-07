"use client";

import { type ReactNode, useEffect, useState } from "react";

import {
  awaitDesktopRuntimeConnection,
  exportDesktopCaptureDiagnostics,
  isDesktopRuntime,
  restoreDesktopCloseToTrayPreference,
  RUNTIME_FAILED_CODE,
} from "@/lib/desktop";
import { logFrontendError } from "@/lib/frontend-log";
import { useT } from "@/lib/i18n";
import { Button, ErrorState } from "@/ui/primitives";

type GateState = "starting" | "ready" | "failed";

async function showDesktopWindow(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    await win.show();
    await win.setFocus();
  } catch {
  }
}

export function RuntimeGate({ children }: { children: ReactNode }) {
  const t = useT();
  const [state, setState] = useState<GateState>("starting");
  const [slowStarted, setSlowStarted] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      if (isDesktopRuntime()) {
        try {
          await restoreDesktopCloseToTrayPreference();
        } catch (error) {
          logFrontendError("close-to-tray-restore", String(error));
        }
      }
      await showDesktopWindow();
    })();
  }, []);

  useEffect(() => {
    if (!isDesktopRuntime()) {
      setState("ready");
      return undefined;
    }
    document.documentElement.classList.add("ac-window-rounded");
    let cancelled = false;
    void (async () => {
      try {
        await awaitDesktopRuntimeConnection();
        if (!cancelled) setState("ready");
      } catch (error) {
        if (!cancelled && error === RUNTIME_FAILED_CODE) setState("failed");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state !== "starting") return undefined;
    const timer = window.setTimeout(() => setSlowStarted(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  if (state === "ready") return <>{children}</>;

  if (state === "failed") {
    const handleExport = () => {
      setExportNote(null);
      exportDesktopCaptureDiagnostics()
        .then((path) => setExportNote(path ? t("desktop.runtime.exportDone") : null))
        .catch(() => setExportNote(t("desktop.runtime.exportFailed")));
    };
    return (
      <div className="task3-runtime-gate">
        <ErrorState
          title={t("desktop.runtime.failedTitle")}
          style={{ maxWidth: 480, padding: "var(--space-6)" }}
        >
          <img
            className="task3-runtime-gate__mark"
            style={{ height: 52, marginBottom: "var(--space-3)", width: 52 }}
            src="/logo-mark.png"
            alt=""
          />
          <p style={{ lineHeight: 1.7, margin: "0 0 var(--space-4)" }}>
            {t("desktop.runtime.failedBody")}
          </p>
          <Button onClick={handleExport} variant="secondary">
            {t("desktop.runtime.exportDiagnostics")}
          </Button>
          {exportNote ? (
            <p style={{ margin: "var(--space-4) 0 0" }}>{exportNote}</p>
          ) : null}
        </ErrorState>
      </div>
    );
  }

  return (
    <div className="task3-runtime-gate">
      <div className="task3-runtime-gate__col">
        <img className="task3-runtime-gate__mark" src="/logo-mark.png" alt="" />
        <div className="task3-runtime-gate__brand">Aiming Cookie</div>
        <div className="task3-runtime-gate__track">
          <div className="task3-runtime-gate__thumb" />
        </div>
        <div className="task3-runtime-gate__status">{t("desktop.runtime.starting")}</div>
        {slowStarted ? (
          <div className="task3-runtime-gate__hint">{t("desktop.runtime.slowHint")}</div>
        ) : null}
      </div>
    </div>
  );
}
