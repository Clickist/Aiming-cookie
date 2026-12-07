"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useT } from "@/lib/i18n";
import { formatDownloadedMb, formatDownloadSpeed, type DesktopUpdate, type DesktopUpdateProgress } from "@/lib/updater";
import { Button } from "@/ui/primitives";

type UpdatePhase = "ready" | "installing" | "failed" | "restart-required" | "restart-failed";

export function UpdatePrompt({
  update,
  onDismiss,
  blocked = false,
}: {
  update: DesktopUpdate;
  onDismiss: () => void;
  blocked?: boolean;
}) {
  const [phase, setPhase] = useState<UpdatePhase>("ready");
  const [progress, setProgress] = useState<DesktopUpdateProgress | null>(null);
  const progressRef = useRef<DesktopUpdateProgress | null>(null);
  const frameRef = useRef<number | null>(null);
  const t = useT();

  const flushProgress = useCallback(() => {
    frameRef.current = null;
    setProgress(progressRef.current);
  }, []);

  useEffect(
    () => () => {
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  const install = useCallback(async () => {
    setPhase("installing");
    setProgress(null);
    progressRef.current = null;
    try {
      const result = await update.install((p) => {
        progressRef.current = p;
        if (p.finished) {
          if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
          frameRef.current = null;
          setProgress(p);
          return;
        }
        if (frameRef.current == null) frameRef.current = requestAnimationFrame(flushProgress);
      });
      setPhase(result.status);
    } catch {
      setProgress(null);
      progressRef.current = null;
      setPhase("failed");
    }
  }, [update, flushProgress]);

  const awaitingRestart = phase === "restart-required" || phase === "restart-failed";
  const restart = useCallback(async () => {
    if (!awaitingRestart || blocked) return;
    try {
      await update.restart();
    } catch {
      setPhase("restart-failed");
    }
  }, [awaitingRestart, blocked, update]);

  const p = progress ?? { contentLength: null, downloadedBytes: 0, bytesPerSecond: 0, finished: false };
  const ratio = p.contentLength ? Math.min(1, p.downloadedBytes / p.contentLength) : null;
  const percent = ratio != null ? Math.floor(ratio * 100) : null;
  const bytesLabel =
    p.contentLength != null
      ? `${formatDownloadedMb(p.downloadedBytes)} / ${formatDownloadedMb(p.contentLength)}`
      : formatDownloadedMb(p.downloadedBytes);
  const rightLabel = p.finished
    ? "100%"
    : percent != null
      ? `${percent}% · ${formatDownloadSpeed(p.bytesPerSecond)}`
      : formatDownloadSpeed(p.bytesPerSecond);
  return (
    <div aria-label={t("update.prompt.ariaLabel")} className="task3-update-prompt" role="alertdialog">
      <p className="task3-update-prompt-title">{t("update.prompt.title", { version: update.version })}</p>
      <p className="task3-update-prompt-note">
        {phase === "installing"
          ? progress?.finished
            ? t("update.prompt.noteDownloadedInstalling")
            : t("update.prompt.noteDownloading")
          : awaitingRestart
            ? blocked
              ? t("update.prompt.noteCoachBusy")
              : t(phase === "restart-failed" ? "update.prompt.noteRestartFailed" : "update.prompt.noteRestartRequired")
          : phase === "failed"
            ? t("update.prompt.noteFailed")
            : blocked
              ? t("update.prompt.noteCoachBusy")
              : t("update.prompt.noteReady")}
      </p>
      {phase === "installing" ? (
        <>
          <div className="task3-update-prompt-bar" data-indeterminate={ratio == null || undefined}>
            <i style={ratio != null ? { width: `${(ratio * 100).toFixed(1)}%` } : undefined} />
          </div>
          <div aria-live="polite" className="task3-update-prompt-meta">
            <span>{bytesLabel}</span>
            <span className="task3-update-prompt-meta-strong">{rightLabel}</span>
          </div>
        </>
      ) : null}
      <div className="task3-update-prompt-actions">
        {awaitingRestart ? (
          <Button disabled={blocked} onClick={() => void restart()} size="compact">
            {t("update.prompt.restartNow")}
          </Button>
        ) : (
          <Button disabled={phase === "installing" || blocked} onClick={() => void install()} size="compact">
            {phase === "failed" ? t("update.prompt.retry") : t("update.prompt.installNow")}
          </Button>
        )}
        <Button disabled={phase === "installing"} onClick={onDismiss} size="compact" variant="secondary">
          {t("update.prompt.later")}
        </Button>
      </div>
    </div>
  );
}
