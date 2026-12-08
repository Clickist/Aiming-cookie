"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { getVersion } from "@tauri-apps/api/app";

import {
  deleteCalibrationProfile,
  getAnalysisCleanupSettings,
  getCalibrationProfile,
  getCaptureStatus,
  getExternalTelemetry,
  getProviderCatalog,
  getStorage,
  listIncompleteCaptures,
  listKovaakRuns,
  listProviderProfiles,
  removeIncompleteCapture,
  removeRunEvidence,
  revealStorageItem,
  saveAnalysisCleanupSettings,
  saveCalibrationProfile,
} from "@/lib/api";
import { presentStorageCategories } from "@/lib/contracts";
import { describeCaptureRunEvent, summarizeCaptureRunStatus } from "@/lib/capture-events";
import { getCoachRunActive, useCoachRunActive } from "@/lib/coach-run-activity";
import { describeEncoderPath } from "@/lib/encoder-path-label";
import { getLocale, t, useLocale, useT, type Locale, type MessageKey } from "@/lib/i18n";
import { DIAGNOSTICS_UPLOAD_NOT_CONFIGURED, exportDesktopCaptureDiagnostics, getDesktopWindowCaptureStatus, isDesktopRuntime, pickDesktopDirectory, setDesktopCaptureEnabled, uploadDesktopCaptureDiagnostics, type DesktopWindowCaptureStatus } from "@/lib/desktop";
import { logFrontendError } from "@/lib/frontend-log";
import {
  copyTextToClipboard,
  getStorageLocationStatus,
  migrationFailureKey,
  migrationPercent,
  setStorageLocation,
  type StorageLocationStatusV1,
} from "@/lib/storage-location";
import { checkForDesktopUpdate, formatDownloadedMb, formatDownloadSpeed, type DesktopUpdate, type DesktopUpdateProgress } from "@/lib/updater";
import { KovaaKConnectionPanel } from "@/components/kovaak/KovaaKConnectionPanel";
import { KovaaKDirectoriesPanel } from "@/components/kovaak/KovaaKDirectoriesPanel";
import { KnowledgeSettingsSection } from "@/components/task6/KnowledgeSettingsSection";
import { ProviderSettingsSection } from "@/components/task6/ProviderSettingsSection";
import { CloseToTraySetting } from "@/components/task6/CloseToTraySetting";
import type {
  AnalysisCleanupSettingsV1,
  CalibrationProfileV1,
  CaptureStatusV1,
  ExternalTelemetryConfigV1,
  IncompleteCaptureItemV1,
  KovaaKRunListItem,
  ProviderCatalogV1,
  ProviderProfile,
  StorageResponse,
} from "@/lib/types";
import {
  Button,
  Dialog,
  ErrorState,
  FieldControl,
  IconButton,
  Loading,
  Notice,
  Panel,
  Status,
  Toast,
} from "@/ui/primitives";
import { IconChevronLeft } from "@/ui/icons";
import { useTheme } from "@/ui/theme";
import { startWindowDraggingOnBackground } from "@/components/task3/TauriWindowControls";

type ConfirmAction = {
  title: string;
  impact: string;
  run: () => Promise<void>;
} | null;

const STORAGE_COLORS = [
  "var(--on-surface)",
  "var(--outline)",
  "var(--on-surface-variant)",
  "var(--outline-variant)",
];

const RECENT_CAPTURE_EVENTS_LIMIT = 8;

type AppUpdateCheckState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "latest" }
  | { phase: "available"; update: DesktopUpdate }
  | { phase: "error" };

export function AppUpdatePanel({
  desktopRuntime = isDesktopRuntime,
  readVersion = getVersion,
  checkUpdate = checkForDesktopUpdate,
}: {
  desktopRuntime?: typeof isDesktopRuntime;
  readVersion?: typeof getVersion;
  checkUpdate?: typeof checkForDesktopUpdate;
} = {}) {
  const t = useT();
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [checkState, setCheckState] = useState<AppUpdateCheckState>({ phase: "idle" });
  const [installPhase, setInstallPhase] = useState<"ready" | "installing" | "failed" | "restart-required" | "restart-failed">("ready");
  const [progress, setProgress] = useState<DesktopUpdateProgress | null>(null);
  const progressRef = useRef<DesktopUpdateProgress | null>(null);
  const frameRef = useRef<number | null>(null);
  const coachRunActive = useCoachRunActive();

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

  useEffect(() => {
    if (!desktopRuntime()) return undefined;
    let cancelled = false;
    void readVersion()
      .then((version) => {
        if (!cancelled) setAppVersion(version);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [desktopRuntime, readVersion]);

  const checkNow = useCallback(async () => {
    setCheckState({ phase: "checking" });
    try {
      const update = await checkUpdate();
      setCheckState(update ? { phase: "available", update } : { phase: "latest" });
    } catch {
      setCheckState({ phase: "error" });
    }
  }, [checkUpdate]);

  const installNow = useCallback(async () => {
    if (checkState.phase !== "available") return;
    setInstallPhase("installing");
    setProgress(null);
    progressRef.current = null;
    try {
      const result = await checkState.update.install((p) => {
        progressRef.current = p;
        if (p.finished) {
          if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
          frameRef.current = null;
          setProgress(p);
          return;
        }
        if (frameRef.current == null) frameRef.current = requestAnimationFrame(flushProgress);
      });
      setInstallPhase(result.status);
    } catch {
      setProgress(null);
      progressRef.current = null;
      setInstallPhase("failed");
    }
  }, [checkState, flushProgress]);

  const restartRequired = installPhase === "restart-required" || installPhase === "restart-failed";
  const restartNow = useCallback(async () => {
    if (checkState.phase !== "available" || !restartRequired || coachRunActive) return;
    try {
      await checkState.update.restart();
    } catch {
      setInstallPhase("restart-failed");
    }
  }, [checkState, restartRequired, coachRunActive]);

  if (!desktopRuntime()) {
    return <p className="task6-muted">{t("settings.update.browserOnly")}</p>;
  }
  const installing = installPhase === "installing";
  const installFailed = installPhase === "failed";
  const liveProgress = installing ? progress : null;
  const downloadDone = liveProgress?.finished ?? false;
  const downloadRatio = liveProgress?.contentLength
    ? Math.min(1, liveProgress.downloadedBytes / liveProgress.contentLength)
    : null;
  const downloadPct = downloadRatio != null ? Math.floor(downloadRatio * 100) : null;
  const downloadBytes =
    liveProgress == null
      ? ""
      : liveProgress.contentLength != null
        ? `${formatDownloadedMb(liveProgress.downloadedBytes)} / ${formatDownloadedMb(liveProgress.contentLength)}`
        : formatDownloadedMb(liveProgress.downloadedBytes);
  const chip =
    checkState.phase === "latest" ? { tone: "ok", label: t("settings.update.chipLatest") }
    : checkState.phase === "checking" ? { tone: "idle", label: t("settings.update.chipChecking") }
    : checkState.phase === "error" ? { tone: "idle", label: t("settings.update.chipError") }
    : checkState.phase !== "available" ? { tone: "idle", label: t("settings.update.chipIdle") }
    : restartRequired ? { tone: "new", label: t("settings.update.chipRestartRequired") }
    : installFailed ? { tone: "idle", label: t("settings.update.chipInstallFailed") }
    : installing
      ? downloadDone ? { tone: "new", label: t("settings.update.chipInstalling") }
        : downloadPct != null
          ? { tone: "new", label: t("settings.update.chipDownloading", { pct: downloadPct }) }
          : { tone: "new", label: t("settings.update.chipDownloadingPlain") }
      : { tone: "new", label: t("settings.update.chipAvailable") };
  return (
    <div className="task6-app-update">
      <div className="task6-app-update-head">
        <h3 className="task6-profile-group-title">{t("settings.update.title")}</h3>
        <span className="task6-update-chip" data-tone={chip.tone}>{chip.label}</span>
      </div>
      <div className="task6-app-update-row">
        <p className="task6-muted">
          {t("settings.update.currentVersion")}{appVersion ? t("settings.update.versionSuffix", { version: appVersion }) : ""}
          {checkState.phase === "checking" ? t("settings.update.checkingSuffix") : null}
          {checkState.phase === "error" ? t("settings.update.errorSuffix") : null}
          {installPhase === "restart-failed" ? ` · ${t("update.prompt.noteRestartFailed")}`
            : restartRequired ? t("settings.update.restartRequiredSuffix") : null}
          {installFailed ? t("settings.update.installFailedSuffix") : null}
          {installing ? (downloadDone ? t("settings.update.installingSuffix") : t("settings.update.downloadingSuffix")) : null}
          {coachRunActive ? t("update.prompt.noteCoachBusy") : null}
        </p>
        <div className="task6-inline-actions">
          <Button
            disabled={checkState.phase === "checking" || installing || restartRequired}
            onClick={() => void checkNow()}
            size="compact"
            variant="secondary"
          >
            {t("settings.update.checkButton")}
          </Button>
          {checkState.phase === "available" && !installing ? (
            restartRequired ? (
              <Button disabled={coachRunActive} onClick={() => void restartNow()} size="compact">
                {t("settings.update.restartNow")}
              </Button>
            ) : (
              <Button disabled={coachRunActive} onClick={() => void installNow()} size="compact">
                {installFailed ? t("update.prompt.retry") : t("settings.update.updateTo", { version: checkState.update.version })}
              </Button>
            )
          ) : null}
        </div>
      </div>
      {liveProgress ? (
        <div className="task6-app-update-progress">
          <div className="task6-update-bar" data-indeterminate={downloadRatio == null || undefined}>
            <i style={downloadRatio != null ? { width: `${(downloadRatio * 100).toFixed(1)}%` } : undefined} />
          </div>
          <div aria-live="polite" className="task6-update-meta">
            <span>
              {downloadPct != null ? <><b>{downloadPct}%</b> · </> : null}
              {downloadBytes}
            </span>
            <span>{downloadDone ? t("settings.update.installingSpeed") : formatDownloadSpeed(liveProgress.bytesPerSecond)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function StorageLocationCard({
  ask,
  notify,
}: {
  ask: (title: string, impact: string, run: () => Promise<void>) => void;
  notify: (message: string) => void;
}) {
  const t = useT();
  const [status, setStatus] = useState<StorageLocationStatusV1 | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await getStorageLocationStatus());
    } catch {
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const migration = status?.migration ?? null;
  const migrationActive = migration?.phase === "planned" || migration?.phase === "running";
  useEffect(() => {
    if (!migrationActive) return undefined;
    const timer = window.setInterval(() => void load(), 1_000);
    return () => window.clearInterval(timer);
  }, [load, migrationActive]);

  const copyPath = async () => {
    if (!status) return;
    notify((await copyTextToClipboard(status.effectiveRoot)) ? t("settings.storage.location.copied") : t("settings.storage.location.copyFailed"));
  };

  const reportFailure = (failure: unknown) => {
    setError(failure instanceof Error ? failure.message : t("settings.storage.location.errorUnknown"));
  };

  const pick = async (): Promise<string | null> => {
    setBusy(true);
    try {
      return await pickDesktopDirectory(t("settings.storage.location.pickerTitle"));
    } catch {
      setError(t("settings.storage.location.pickerFailed"));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const changeLocation = async () => {
    if (getCoachRunActive()) {
      notify(t("settings.storage.location.coachBusy"));
      return;
    }
    const current = status?.effectiveRoot ?? "";
    const picked = await pick();
    if (!picked) return;
    ask(
      t("settings.storage.location.changeTitle"),
      t("settings.storage.location.changeImpact", { from: current, to: picked }),
      async () => {
        try {
          const next = await setStorageLocation(picked);
          setStatus(next);
          setError(null);
          notify(t("settings.storage.location.restartPending", { path: next.customRoot ?? next.defaultRoot }));
        } catch (failure) {
          reportFailure(failure);
        }
      },
    );
  };

  const restoreLocation = async () => {
    if (getCoachRunActive()) {
      notify(t("settings.storage.location.coachBusy"));
      return;
    }
    const target = status?.defaultRoot ?? "";
    ask(
      t("settings.storage.location.restoreTitle"),
      t("settings.storage.location.restoreImpact", { to: target }),
      async () => {
        try {
          const next = await setStorageLocation(null);
          setStatus(next);
          setError(null);
          notify(t("settings.storage.location.restartPending", { path: next.defaultRoot }));
        } catch (failure) {
          reportFailure(failure);
        }
      },
    );
  };

  const migrationLine = (() => {
    if (!migration) return null;
    if (migration.phase === "planned") return t("settings.storage.location.migrationPlanned");
    if (migration.phase === "running") {
      const percent = migrationPercent(migration);
      const values = {
        moved: migration.movedEntries.length,
        total: migration.movedEntries.length + migration.pendingEntries.length,
        copied: formatBytes(migration.copiedBytes),
        all: formatBytes(migration.totalBytes),
      };
      return percent == null
        ? t("settings.storage.location.migrationRunning", values)
        : t("settings.storage.location.migrationRunningPercent", { ...values, percent });
    }
    if (migration.phase === "partial") {
      return t("settings.storage.location.migrationPartial", {
        count: migration.pendingEntries.length,
      });
    }
    if (migration.phase === "failed") {
      return t("settings.storage.location.migrationFailed", { reason: t(migrationFailureKey(migration)) });
    }
    return t("settings.storage.location.migrationDone");
  })();

  return (
    <Panel>
      <h3 className="task6-profile-group-title">{t("settings.storage.location.title")}</h3>
      <p className="task6-card-desc">{t("settings.storage.location.desc")}</p>
      <div className="task6-storage-location">
        <span className="task6-form-row-label">{t("settings.storage.location.current")}</span>
        <span className="task6-storage-location-path">{status?.effectiveRoot ?? t("settings.storage.loading")}</span>
        <Button disabled={!status} onClick={() => void copyPath()} size="compact" variant="ghost">{t("settings.storage.location.copy")}</Button>
      </div>
      {status?.restartRequired ? (
        <p className="task6-storage-location-pending">
          {t("settings.storage.location.restartPending", { path: status.customRoot ?? status.defaultRoot })}
        </p>
      ) : null}
      {migrationLine ? (
        <p className={migration?.phase === "failed" ? "task6-storage-location-error" : "task6-muted"}>{migrationLine}</p>
      ) : null}
      {error ? <p className="task6-storage-location-error">{error}</p> : null}
      <div className="task6-storage-location-actions">
        <Button disabled={busy || migration?.phase === "running"} onClick={() => void changeLocation()} size="compact">{t("settings.storage.location.change")}</Button>
        <Button disabled={busy || !status?.customRoot || migration?.phase === "running"} onClick={() => void restoreLocation()} size="compact" variant="secondary">{t("settings.storage.location.restore")}</Button>
      </div>
    </Panel>
  );
}

function AnalysisCleanupCard({ notify }: { notify: (message: string) => void }) {
  const t = useT();
  const [settings, setSettings] = useState<AnalysisCleanupSettingsV1 | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [limitGb, setLimitGb] = useState("10");
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    getAnalysisCleanupSettings()
      .then((next) => {
        if (disposed) return;
        setSettings(next);
        setEnabled(next.enabled);
        setLimitGb(String(Math.round(next.limit_bytes / 1024 ** 3)));
      })
      .catch(() => {
        if (!disposed) setLoadFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const apply = async () => {
    const gigabytes = Number(limitGb);
    if (!Number.isFinite(gigabytes) || gigabytes < 1) {
      notify(t("settings.storage.cleanupCap.invalidLimit"));
      return;
    }
    setBusy(true);
    try {
      const next = await saveAnalysisCleanupSettings({
        enabled,
        limit_bytes: Math.round(gigabytes * 1024 ** 3),
      });
      setSettings(next);
      setEnabled(next.enabled);
      setLimitGb(String(Math.round(next.limit_bytes / 1024 ** 3)));
      notify(t("settings.storage.cleanupCap.applied"));
    } catch {
      notify(t("settings.storage.cleanupCap.applyFailed"));
    } finally {
      setBusy(false);
    }
  };

  const lastRun = settings?.last_run ?? null;
  const lastRunFacts = lastRun
    ? [
        t("settings.storage.cleanupCap.lastRun", {
          count: lastRun.removed.length,
          bytes: formatBytes(lastRun.removed.reduce((sum, item) => sum + item.bytes, 0)),
        }),
      ]
    : [t("settings.storage.cleanupCap.lastRunNone")];

  return (
    <Panel>
      <h3 className="task6-profile-group-title">{t("settings.storage.cleanupCap.title")}</h3>
      <p className="task6-card-desc">{t("settings.storage.cleanupCap.desc")}</p>
      {loadFailed ? <p className="task6-storage-location-error">{t("settings.storage.cleanupCap.loadFailed")}</p> : null}
      {settings ? (
        <>
          <div className="task6-toggle-rows">
            <div className="task6-toggle-row">
              <div className="task6-toggle-row-text">
                <span>{t("settings.storage.cleanupCap.enable")}</span>
              </div>
              <div className="task6-toggle-row-side">
                <input
                  checked={enabled}
                  onChange={(event) => setEnabled(event.target.checked)}
                  type="checkbox"
                  aria-label={t("settings.storage.cleanupCap.enable")}
                />
              </div>
            </div>
            <div className="task6-toggle-row">
              <div className="task6-toggle-row-text">
                <span>{t("settings.storage.cleanupCap.limitLabel")}</span>
              </div>
              <div className="task6-toggle-row-side">
                <FieldControl
                  aria-label={t("settings.storage.cleanupCap.limitLabel")}
                  inputMode="decimal"
                  min="1"
                  step="1"
                  type="number"
                  value={limitGb}
                  onChange={(event) => setLimitGb(event.target.value)}
                />
              </div>
            </div>
          </div>
          <div className="task6-storage-location-actions">
            <Button disabled={busy} onClick={() => void apply()} size="compact" variant="secondary">
              {t("settings.storage.cleanupCap.apply")}
            </Button>
          </div>
          <p className="task6-muted">{lastRunFacts.join(" ")}</p>
        </>
      ) : !loadFailed ? (
        <Loading>{t("settings.storage.loading")}</Loading>
      ) : null}
    </Panel>
  );
}

function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(getLocale() === "en-US" ? "en-US" : "zh-CN", { month: "long", day: "numeric" }).format(date);
}

function captureLabel(value: boolean | null | undefined, yes: string, no: string): string {
  if (value == null) return t("settings.capture.unknown");
  return value ? yes : no;
}

function incompleteReasonLabel(value: IncompleteCaptureItemV1["reason"]): string {
  return value === "interrupted_finalization" ? t("settings.storage.reasonInterrupted") : t("settings.storage.reasonUncategorized");
}

const NAV_ITEMS = [
  { id: "general", label: "settings.nav.general" },
  { id: "llm-provider", label: "settings.nav.llmProvider" },
  { id: "knowledge", label: "settings.nav.knowledge" },
  { id: "capture", label: "settings.nav.capture" },
  { id: "performance", label: "settings.nav.performance" },
  { id: "kovaak", label: "settings.nav.kovaak" },
  { id: "storage", label: "settings.nav.storage" },
] as const satisfies ReadonlyArray<{ id: string; label: MessageKey }>;

type SettingsSectionId = (typeof NAV_ITEMS)[number]["id"];

const HASH_SECTION_ALIASES: Record<string, SettingsSectionId> = {
  "app-update": "general",
  advanced: "capture",
  capture: "capture",
  general: "general",
  "external-telemetry": "capture",
  kovaak: "kovaak",
  "kovaak-directories": "kovaak",
  knowledge: "knowledge",
  "llm-provider": "llm-provider",
  performance: "performance",
  profile: "general",
  storage: "storage",
  theme: "general",
};

const CAPTURE_UNAVAILABLE_POLL_LIMIT = 3;

const SETTINGS_POLL_INTERVAL_MS = 3_000;

const CAPTURE_STATUS_FIRST_LOAD_TIMEOUT_MS = 3_000;

type SettingsSnapshot = {
  profiles: ProviderProfile[];
  catalog: ProviderCatalogV1 | null;
  calibration: CalibrationProfileV1;
  capture: CaptureStatusV1 | null;
  storage: StorageResponse | null;
  incomplete: IncompleteCaptureItemV1[];
  runs: KovaaKRunListItem[];
};

let settingsSnapshot: SettingsSnapshot | null = null;

function SettingsExit({ onExit }: { onExit: () => void }) {
  const t = useT();
  return <IconButton className="task6-settings-back" label={t("settings.exit.label")} onClick={onExit} size="compact" title={t("history.page.backToCoach")}><IconChevronLeft /></IconButton>;
}

export function SettingsWorkspace() {
  const router = useRouter();
  const t = useT();
  const { preference, setPreference } = useTheme();
  const { locale, setLocale: applyLocale } = useLocale();
  const [profiles, setProfiles] = useState<ProviderProfile[]>([]);
  const authorizationRevision = useRef(0);
  const applyAuthorizedProfile = useCallback((saved: ProviderProfile) => {
    authorizationRevision.current += 1;
    const replace = (items: ProviderProfile[]) => items.map((profile) => profile.id === saved.id ? saved : profile);
    if (settingsSnapshot) {
      settingsSnapshot = { ...settingsSnapshot, profiles: replace(settingsSnapshot.profiles) };
    }
    setProfiles(replace);
  }, []);
  const [catalog, setCatalog] = useState<ProviderCatalogV1 | null>(null);
  const [calibration, setCalibration] = useState<CalibrationProfileV1 | null>(null);
  const [capture, setCapture] = useState<CaptureStatusV1 | null>(null);
  const [windowCapture, setWindowCapture] = useState<DesktopWindowCaptureStatus | null>(null);
  const [storage, setStorage] = useState<StorageResponse | null>(null);
  const [incomplete, setIncomplete] = useState<IncompleteCaptureItemV1[]>([]);
  const [runs, setRuns] = useState<KovaaKRunListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [cmPer360, setCmPer360] = useState("");
  const [fov, setFov] = useState("");
  const [activeNav, setActiveNav] = useState<SettingsSectionId>(NAV_ITEMS[0].id);
  const [captureConsent, setCaptureConsent] = useState(false);
  const [externalTelemetry, setExternalTelemetry] = useState<ExternalTelemetryConfigV1 | null>(null);
  const [diagnosticExporting, setDiagnosticExporting] = useState(false);
  const [diagnosticUploading, setDiagnosticUploading] = useState(false);
  const [diagnosticUploadId, setDiagnosticUploadId] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const desktop = isDesktopRuntime();

  const exportCaptureDiagnostics = async () => {
    setDiagnosticExporting(true);
    try {
      const path = await exportDesktopCaptureDiagnostics();
      if (path) setFeedback(t("settings.feedback.logsExported", { path }));
    } catch (error) {
      logFrontendError("capture-diagnostics-export", error instanceof Error ? error.message : String(error));
      setFeedback(t("settings.feedback.logsExportFailed"));
    } finally {
      setDiagnosticExporting(false);
    }
  };

  const uploadCaptureDiagnostics = async () => {
    setDiagnosticUploading(true);
    try {
      const id = await uploadDesktopCaptureDiagnostics();
      setDiagnosticUploadId(id);
      setFeedback(t("settings.feedback.uploadDone", { id }));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      logFrontendError("capture-diagnostics-upload", code || String(error));
      if (code === DIAGNOSTICS_UPLOAD_NOT_CONFIGURED) {
        setFeedback(t("settings.feedback.uploadNotConfigured"));
      } else if (code === "UPLOAD_RATE_LIMITED") {
        setFeedback(t("settings.feedback.uploadRateLimited"));
      } else if (code === "UPLOAD_QUOTA_EXCEEDED") {
        setFeedback(t("settings.feedback.uploadQuotaExceeded"));
      } else {
        setFeedback(t("settings.feedback.uploadFailed"));
      }
    } finally {
      setDiagnosticUploading(false);
    }
  };

  const reveal = async (request: Parameters<typeof revealStorageItem>[0]) => {
    try {
      await revealStorageItem(request);
    } catch {
      setFeedback(t("settings.feedback.revealFailed"));
    }
  };

  const selectSection = (id: SettingsSectionId) => {
    setActiveNav(id);
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };

  const applySnapshot = useCallback((snapshot: SettingsSnapshot) => {
    setProfiles(snapshot.profiles);
    setCatalog(snapshot.catalog);
    setCalibration(snapshot.calibration);
    setCmPer360(snapshot.calibration.values.cm_per_360?.toString() ?? "");
    setFov(snapshot.calibration.values.fov?.toString() ?? "");
    setCapture(snapshot.capture);
    setStorage(snapshot.storage);
    setIncomplete(snapshot.incomplete);
    setRuns(snapshot.runs);
  }, []);

  const refreshRemote = useCallback(async () => {
    const revision = authorizationRevision.current;
    const heavyPromise = desktop
      ? Promise.all([getStorage(), listIncompleteCaptures()])
        .then(([nextStorage, nextIncomplete]) => {
          setStorage(nextStorage);
          setIncomplete(nextIncomplete.items);
          if (settingsSnapshot) {
            settingsSnapshot = { ...settingsSnapshot, storage: nextStorage, incomplete: nextIncomplete.items };
          }
        })
        .catch(() => {
        })
      : null;
    const captureTimeout = new Promise<null>((resolve) => {
      window.setTimeout(() => resolve(null), CAPTURE_STATUS_FIRST_LOAD_TIMEOUT_MS);
    });
    const [profileResult, catalogResult, calibrationResult, captureResult, runResult] = await Promise.all([
      listProviderProfiles(),
      getProviderCatalog().catch(() => null),
      getCalibrationProfile(),
      desktop ? Promise.race([getCaptureStatus(), captureTimeout]) : Promise.resolve(null),
      desktop ? listKovaakRuns().then((result) => result.runs) : Promise.resolve<KovaaKRunListItem[]>([]),
    ]);
    const nextProfiles = revision !== authorizationRevision.current && settingsSnapshot
      ? settingsSnapshot.profiles
      : profileResult.profiles;
    setProfiles(nextProfiles);
    setCatalog(catalogResult);
    setCalibration(calibrationResult);
    setCmPer360(calibrationResult.values.cm_per_360?.toString() ?? "");
    setFov(calibrationResult.values.fov?.toString() ?? "");
    setCapture(captureResult);
    setRuns(runResult);
    setLoadError(catalogResult === null);
    settingsSnapshot = {
      profiles: nextProfiles,
      catalog: catalogResult,
      calibration: calibrationResult,
      capture: captureResult,
      storage: settingsSnapshot?.storage ?? null,
      incomplete: settingsSnapshot?.incomplete ?? [],
      runs: runResult,
    };
  }, [desktop]);

  const refresh = useCallback(async (force = false) => {
    if (!force && settingsSnapshot) {
      applySnapshot(settingsSnapshot);
      setLoadError(settingsSnapshot.catalog === null);
      setLoading(false);
      void refreshRemote().catch(() => setLoadError(true));
      return;
    }
    try {
      await refreshRemote();
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [applySnapshot, refreshRemote]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unavailableStreak = 0;
    let timer: number | undefined;
    const pollCaptureStatus = async () => {
      void getExternalTelemetry().then(setExternalTelemetry).catch(() => undefined);
      try {
        const next = await getCaptureStatus();
        if (disposed) return;
        if (next.availability === "unavailable") {
          unavailableStreak += 1;
          if (unavailableStreak < CAPTURE_UNAVAILABLE_POLL_LIMIT) return;
        } else {
          unavailableStreak = 0;
        }
        setCapture(next);
      } catch {
      }
    };
    const startPolling = () => {
      window.clearInterval(timer);
      timer = window.setInterval(() => void pollCaptureStatus(), SETTINGS_POLL_INTERVAL_MS);
    };
    const stopPolling = () => {
      window.clearInterval(timer);
      timer = undefined;
    };
    const handleVisibility = () => (document.hidden ? stopPolling() : startPolling());
    startPolling();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      stopPolling();
    };
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let timer: number | undefined;
    const pollWindowCaptureStatus = async () => {
      try {
        const next = await getDesktopWindowCaptureStatus();
        if (!disposed) setWindowCapture(next);
      } catch {
      }
    };
    const startPolling = () => {
      void pollWindowCaptureStatus();
      timer = window.setInterval(() => void pollWindowCaptureStatus(), SETTINGS_POLL_INTERVAL_MS);
    };
    const stopPolling = () => {
      window.clearInterval(timer);
      timer = undefined;
    };
    const handleVisibility = () => (document.hidden ? stopPolling() : startPolling());
    startPolling();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      stopPolling();
    };
  }, [desktop]);

  useEffect(() => {
    const syncActiveNav = () => {
      const hash = window.location.hash.slice(1);
      setActiveNav(HASH_SECTION_ALIASES[hash] ?? NAV_ITEMS[0].id);
    };

    syncActiveNav();
    window.addEventListener("hashchange", syncActiveNav);
    return () => window.removeEventListener("hashchange", syncActiveNav);
  }, []);

  const ask = (title: string, impact: string, run: () => Promise<void>) => {
    setConfirmAction({ title, impact, run });
  };

  const confirm = async () => {
    if (!confirmAction) return;
    try {
      await confirmAction.run();
      setConfirmAction(null);
      await refresh(true);
    } catch {
      setFeedback(t("settings.feedback.opIncomplete"));
    }
  };

  const saveProfileCalibration = async () => {
    const result = await saveCalibrationProfile({
      cm_per_360: cmPer360 ? Number(cmPer360) : null,
      fov: fov ? Number(fov) : null,
    });
    setCalibration(result);
    setFeedback(t("settings.feedback.profileSaved"));
  };

  const deleteProfileCalibration = async () => {
    const result = await deleteCalibrationProfile();
    setCalibration(result);
    setCmPer360(result.values.cm_per_360?.toString() ?? "");
    setFov(result.values.fov?.toString() ?? "");
    setFeedback(t("settings.feedback.profileDeleted"));
  };

  const latestStatsCalibration = runs.find((run) => run.stats_calibration)?.stats_calibration ?? null;
  const statsCm360Placeholder = latestStatsCalibration?.cm_per_360 != null ? String(latestStatsCalibration.cm_per_360) : t("settings.profile.unsetPlaceholder");
  const statsFovPlaceholder = latestStatsCalibration?.fov != null ? String(latestStatsCalibration.fov) : t("settings.profile.unsetPlaceholder");
  const profileDirty = cmPer360 !== (calibration?.values.cm_per_360?.toString() ?? "") || fov !== (calibration?.values.fov?.toString() ?? "");
  const profileHasInput = Boolean(cmPer360 || fov);
  const profileOverrideActive = !profileDirty && Boolean(calibration?.configured);

  const storageCategories = storage ? presentStorageCategories(storage.categories) : [];
  const totalBytes = storage?.total_bytes ?? 0;
  const storageBar = totalBytes > 0
    ? storageCategories.map(([, bytes]) => Math.max(0, bytes / totalBytes * 100))
    : [];

  const recentRuns = useMemo(
    () => [...runs]
      .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))
      .slice(0, RECENT_CAPTURE_EVENTS_LIMIT),
    [runs],
  );
  const externalBroken = externalTelemetry?.activation === "failed"
    || externalTelemetry?.activation === "runtime_unavailable";
  const telemetryRestartExhausted = capture?.telemetry_capture?.restart_exhausted === true;
  const captureIssue = (capture ? capture.runtime_health !== "healthy" : false) || externalBroken || telemetryRestartExhausted;
  const encoderPathDisplay = describeEncoderPath(windowCapture ? windowCapture.encoderPath : null);

  const cleanupRows = useMemo(() => runs
    .filter((run) => run.video_artifact_ref || run.trace_quality.state === "attached")
    .map((run) => {
      const sizes = [run.video_size_bytes, run.raw_size_bytes]
        .filter((size): size is number => typeof size === "number" && size >= 0);
      const kinds = [
        ...(run.video_artifact_ref ? ["video" as const] : []),
        ...(run.trace_quality.state === "attached" ? ["raw" as const] : []),
      ];
      return {
        run,
        kinds,
        sizeBytes: sizes.length > 0 ? sizes.reduce((sum, size) => sum + size, 0) : null,
      };
    })
    .sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1)), [runs]);

  const sortedIncomplete = useMemo(
    () => [...incomplete].sort((a, b) => b.size_bytes - a.size_bytes),
    [incomplete],
  );

  const themeOptions = [
    { value: "light", label: t("settings.theme.light") },
    { value: "dark", label: t("settings.theme.dark") },
    { value: "system", label: t("settings.theme.system") },
  ] as const;

  const languageOptions = [
    { value: "zh-CN", label: t("settings.language.zh") },
    { value: "en-US", label: t("settings.language.en") },
  ] as const satisfies ReadonlyArray<{ value: Locale; label: string }>;

  if (loadError && !catalog && profiles.length === 0) {
    return <div className="task6-settings-page"><div className="task6-settings-state-header" onMouseDown={startWindowDraggingOnBackground}><SettingsExit onExit={() => router.push("/")} /><span>{t("settings.page.title")}</span></div><ErrorState title={t("settings.error.title")}><Button onClick={() => void refresh(true)} variant="secondary">{t("common.retry")}</Button></ErrorState></div>;
  }

  return (
    <div className="task6-settings-page">
      <aside className="task6-settings-nav" aria-label={t("settings.page.navAria")}>
        <div className="task6-settings-nav-inner">
          <div className="task6-settings-nav-title-row" onMouseDown={startWindowDraggingOnBackground}>
            <SettingsExit onExit={() => router.push("/")} />
            <div className="task6-settings-nav-title">{t("settings.page.title")}</div>
          </div>
          <nav aria-label={t("settings.page.navLabel")}>
            {NAV_ITEMS.map((item) => (
              <button
                aria-current={item.id === activeNav ? "true" : undefined}
                className="task6-settings-nav-link"
                data-current={item.id === activeNav || undefined}
                key={item.id}
                onClick={() => selectSection(item.id)}
                type="button"
              >
                {t(item.label)}
              </button>
            ))}
          </nav>
        </div>
      </aside>

      <div className="task6-settings-main">
        <div className="task6-settings-topband" onMouseDown={startWindowDraggingOnBackground} />
        <div className="task6-settings-content" ref={contentRef}>
        {loadError ? <Notice className="task6-settings-notice" tone="warning" title={t("settings.notice.partialRefreshTitle")}>{t("settings.notice.partialRefreshBody")}</Notice> : null}

        <section className="task6-settings-section" hidden={activeNav !== "general"} id="general" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.general")}</span>
            <span className="task6-settings-section-note">{t("settings.section.generalNote")}</span>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <h3 className="task6-profile-group-title">{t("settings.theme.title")}</h3>
              <p className="task6-card-desc">{t("settings.theme.desc")}</p>
              <div className="task6-theme-cards" role="radiogroup" aria-label={t("settings.theme.modeAria")}>
                {themeOptions.map((mode) => (
                  <label className="task6-theme-card" data-selected={preference === mode.value || undefined} key={mode.value}>
                    <input checked={preference === mode.value} name="theme" onChange={() => setPreference(mode.value)} type="radio" value={mode.value} />
                    <span aria-hidden="true" className="task6-theme-card-swatch" data-mode={mode.value} />
                    <span className="task6-theme-card-name">{mode.label}</span>
                  </label>
                ))}
              </div>
            </Panel>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <h3 className="task6-profile-group-title">{t("settings.language.title")}</h3>
              <p className="task6-card-desc">{t("settings.language.desc")}</p>
              <div className="task6-theme-cards" role="radiogroup" aria-label={t("settings.language.choiceAria")}>
                {languageOptions.map((option) => (
                  <label className="task6-mode-card" data-selected={locale === option.value || undefined} key={option.value}>
                    <input checked={locale === option.value} name="ui-language" onChange={() => applyLocale(option.value)} type="radio" value={option.value} />
                    <span className="task6-mode-card-name">{option.label}</span>
                  </label>
                ))}
              </div>
            </Panel>
          </div>
          {desktop ? (
            <div className="task6-settings-subsection">
              <CloseToTraySetting locale={locale} />
            </div>
          ) : null}
          <div className="task6-settings-subsection">
            <Panel>
              <h3 className="task6-profile-group-title">{t("settings.profile.defaultsTitle")}</h3>
              <p className="task6-card-desc">{t("settings.profile.defaultsDesc")}</p>
              <div className="task6-profile-fields">
                <div className="task6-form-row">
                  <label className="task6-form-row-label" htmlFor="task6-profile-cm360">cm/360</label>
                  <FieldControl id="task6-profile-cm360" inputMode="decimal" min="0.01" onChange={(event) => setCmPer360(event.target.value)} placeholder={statsCm360Placeholder} step="any" type="number" value={cmPer360} />
                </div>
                <div className="task6-form-row">
                  <label className="task6-form-row-label" htmlFor="task6-profile-fov">FOV</label>
                  <FieldControl id="task6-profile-fov" inputMode="decimal" max="180" min="0.01" onChange={(event) => setFov(event.target.value)} placeholder={statsFovPlaceholder} step="any" type="number" value={fov} />
                </div>
              </div>
              <div className="task6-card-actions">
                {profileOverrideActive ? (
                  <Button onClick={() => void deleteProfileCalibration().catch(() => setFeedback(t("settings.feedback.profileDeleteFailed")))} size="compact" variant="primary">{t("settings.profile.delete")}</Button>
                ) : (
                  <Button disabled={!profileDirty || !profileHasInput} onClick={() => void saveProfileCalibration().catch(() => setFeedback(t("settings.feedback.profileSaveFailed")))} size="compact" variant="primary">{t("settings.profile.save")}</Button>
                )}
              </div>
            </Panel>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <AppUpdatePanel />
            </Panel>
          </div>
        </section>

        <section className="task6-settings-section" data-guidance-target="settings.provider_auth" hidden={activeNav !== "llm-provider"} id="llm-provider" tabIndex={-1}>
          <div className="task6-settings-section-header task6-settings-section-header-stacked">
            <span className="task6-settings-section-title">{t("settings.nav.llmProvider")}</span>
            <span className="task6-settings-section-note">{t("settings.providerSection.note")}</span>
          </div>
          <ProviderSettingsSection
            onAuthorizedProfile={applyAuthorizedProfile}
            catalog={catalog}
            loading={loading}
            notify={setFeedback}
            profiles={profiles}
            refresh={refresh}
          />
        </section>

        <section className="task6-settings-section" hidden={activeNav !== "knowledge"} id="knowledge" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.knowledge")}</span>
            <span className="task6-settings-section-note">{t("settings.knowledgeSection.note")}</span>
          </div>
          <KnowledgeSettingsSection notify={setFeedback} />
        </section>

        <section className="task6-settings-section" data-guidance-target="desktop.capture_control" hidden={activeNav !== "capture"} id="capture" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.capture")}</span>
            <span className="task6-settings-section-note">{t("settings.capture.note")}</span>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <div className="task6-settings-section-header">
                <h3 className="task6-profile-group-title">{t("settings.capture.title")}</h3>
                <span
                  aria-hidden="true"
                  className="task6-capture-status-dot"
                  data-issue={captureIssue || undefined}
                  title={captureIssue ? t("settings.capture.dotIssue") : undefined}
                />
              </div>
              <p className="task6-card-desc">{t("settings.capture.desc")}</p>
              {!desktop ? <Notice className="task6-settings-notice" tone="warning" title={t("settings.capture.browserTitle")}>{t("settings.capture.browserBody")}</Notice> : null}
              {desktop && capture === null ? <Loading>{t("settings.capture.loading")}</Loading> : null}
              {capture?.availability === "unavailable" ? <Notice className="task6-settings-notice" tone="error" title={t("settings.capture.unavailableTitle")}>{capture.error?.message ?? t("settings.capture.unavailableBody")}</Notice> : null}
              {telemetryRestartExhausted ? <Notice className="task6-settings-notice" tone="error" title={t("settings.capture.restartExhaustedTitle")}>{t("settings.capture.restartExhaustedBody")}</Notice> : null}
              {capture ? (
                <div className="task6-toggle-rows">
                  <div className="task6-toggle-row">
                    <div className="task6-toggle-row-text">
                      <span className="task6-muted">
                        {t("settings.capture.togglePrefix")}{capture.capture_enabled == null ? "" : capture.capture_enabled ? t("settings.capture.standbySuffix") : t("settings.capture.offSuffix")}
                        {" · "}{captureLabel(capture.kovaak_process_present, t("settings.capture.processPresent"), t("settings.capture.processAbsent"))}
                      </span>
                    </div>
                    <div className="task6-toggle-row-side">
                      {desktop && capture.capture_enabled != null ? (
                        <Button
                          disabled={!capture.capture_enabled && !captureConsent}
                          onClick={() => void setDesktopCaptureEnabled(!capture.capture_enabled).then(() => refresh(true))}
                          variant="secondary"
                        >
                          {capture.capture_enabled ? t("settings.capture.turnOff") : t("settings.capture.enable")}
                        </Button>
                      ) : (
                        <span className={capture.capture_enabled ? "task6-ok" : undefined}>{captureLabel(capture.capture_enabled, t("settings.capture.standby"), t("settings.capture.off"))}</span>
                      )}
                    </div>
                  </div>
                  {desktop && capture.capture_enabled === false ? (
                    <label className="task6-consent">
                      <input checked={captureConsent} onChange={(event) => setCaptureConsent(event.target.checked)} type="checkbox" />
                      <span>{t("settings.capture.consent")}</span>
                    </label>
                  ) : null}
                </div>
              ) : null}
            </Panel>
          </div>
          {desktop && recentRuns.length > 0 ? (
            <div className="task6-settings-subsection">
              <Panel>
                <h3 className="task6-profile-group-title">{t("settings.capture.recentTitle")}</h3>
                <ul className="task6-capture-event-list">
                  {recentRuns.map((run) => {
                    const described = describeCaptureRunEvent({
                      scenario: run.scenario,
                      video_attached: Boolean(run.video_artifact_ref),
                      video_window_partial: run.limitations.includes("video_window_partial"),
                      raw_attached: run.trace_quality.state === "attached",
                      video_error: run.video_error,
                      trace_error: run.trace_error,
                      finalization_state: run.finalization_state,
                    });
                    const status = summarizeCaptureRunStatus(described.videoStatus, described.traceStatus);
                    return (
                      <li
                        className="task6-capture-event"
                        data-tone={status.tone}
                        key={run.run_ref}
                        title={t("settings.capture.runHoverTitle", { video: described.videoLabel, trace: described.traceLabel })}
                      >
                        <span aria-hidden="true" className="task6-capture-event-dot" />
                        <span className="task6-capture-event-scenario">{described.scenario}</span>
                        <span className="task6-capture-event-status">{status.word}</span>
                      </li>
                    );
                  })}
                </ul>
              </Panel>
            </div>
          ) : null}
          {desktop ? (
            <div className="task6-capture-diagnostics">
              <Button disabled={diagnosticUploading} onClick={() => void uploadCaptureDiagnostics()} variant="primary">
                {diagnosticUploading ? t("settings.capture.uploading") : t("settings.capture.uploadButton")}
              </Button>
              <Button disabled={diagnosticExporting} onClick={() => void exportCaptureDiagnostics()} variant="secondary">
                {diagnosticExporting ? t("settings.capture.packingLogs") : t("settings.capture.exportLogs")}
              </Button>
              {diagnosticUploadId ? (
                <span className="task6-settings-section-hint">{t("settings.capture.lastUploadId", { id: diagnosticUploadId })}</span>
              ) : null}
              <span className="task6-settings-section-hint">{t("settings.capture.diagnosticsHint")}</span>
            </div>
          ) : null}
        </section>

        <section className="task6-settings-section" hidden={activeNav !== "performance"} id="performance" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.performance")}</span>
            <span className="task6-settings-section-note">{t("settings.performance.note")}</span>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              {!desktop ? <p className="task6-muted">{t("settings.performance.desktopOnly")}</p> : null}
              {desktop && windowCapture === null ? <Loading>{t("settings.performance.loading")}</Loading> : null}
              {desktop && windowCapture ? (
                <div className="task6-form-row">
                  <span className="task6-form-row-label">{t("settings.performance.encoderPathLabel")}</span>
                  <span className="task6-update-chip" data-tone={encoderPathDisplay.tone}>
                    {encoderPathDisplay.key ? t(encoderPathDisplay.key) : encoderPathDisplay.raw}
                  </span>
                </div>
              ) : null}
            </Panel>
          </div>
        </section>

        <section className="task6-settings-section" hidden={activeNav !== "kovaak"} id="kovaak" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.kovaak")}</span>
            <span className="task6-settings-section-note">{t("settings.kovaakSection.note")}</span>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <KovaaKDirectoriesPanel context="settings" />
            </Panel>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
              <KovaaKConnectionPanel context="settings" />
            </Panel>
          </div>
        </section>

        <section className="task6-settings-section" data-guidance-target="storage.incomplete" hidden={activeNav !== "storage"} id="storage" tabIndex={-1}>
          <div className="task6-settings-section-header">
            <span className="task6-settings-section-title">{t("settings.nav.storage")}</span>
            <span className="task6-settings-section-note">{t("settings.storage.note")}</span>
          </div>
          <div className="task6-settings-subsection">
            <Panel>
            {!desktop ? <Notice className="task6-settings-notice" tone="warning" title={t("settings.storage.desktopOnlyTitle")}>{t("settings.storage.desktopOnlyBody")}</Notice> : null}
            {desktop && storage === null ? <Loading>{t("settings.storage.loading")}</Loading> : null}
            {storage ? (
              <>
                <div className="task6-storage-total">
                  <span className="task6-storage-total-number">{formatBytes(totalBytes)}</span>
                  <span className="task6-muted">{t("settings.storage.total")}</span>
                </div>
                <div className="task6-storage-bar">
                  {storageBar.map((width, index) => (
                    <div key={index} style={{ width: `${width}%`, background: STORAGE_COLORS[index % STORAGE_COLORS.length] }} />
                  ))}
                </div>
                <div className="task6-storage-legend">
                  {storageCategories.map(([label, bytes], index) => (
                    <span className="task6-storage-legend-item" key={label}>
                      <span aria-hidden="true" className="task6-storage-swatch" style={{ background: STORAGE_COLORS[index % STORAGE_COLORS.length] }} />
                      {label} {formatBytes(bytes)}{totalBytes > 0 ? ` · ${Math.round(bytes / totalBytes * 100)}%` : ""}
                    </span>
                  ))}
                </div>
              </>
            ) : null}
            </Panel>
          </div>
          {desktop ? (
            <div className="task6-settings-subsection">
              <StorageLocationCard ask={ask} notify={setFeedback} />
            </div>
          ) : null}
          {desktop ? (
            <div className="task6-settings-subsection">
              <AnalysisCleanupCard notify={setFeedback} />
            </div>
          ) : null}
          <div className="task6-settings-subsection">
            <Panel>
              <div className="task6-storage-cleanup">
                <h3 className="task6-profile-group-title">{t("settings.storage.cleanupTitle")}</h3>
                {cleanupRows.map(({ run, kinds, sizeBytes }) => {
                  const evidenceLabel =
                    kinds.length === 2 ? t("settings.storage.evidenceVideoRaw") : kinds[0] === "video" ? t("settings.storage.evidenceVideo") : t("settings.storage.evidenceRaw");
                  const facts = [evidenceLabel];
                  if (sizeBytes != null) facts.push(formatBytes(sizeBytes));
                  const dateText = formatDay(run.training_at ?? run.created_at);
                  if (dateText) facts.push(dateText);
                  const removalTitle =
                    kinds.length === 2 ? t("settings.storage.removeVideoRaw") : kinds[0] === "video" ? t("settings.storage.removeVideo") : t("settings.storage.removeRaw");
                  const removalImpact =
                    kinds.length === 2
                      ? t("settings.storage.impactVideoRaw")
                      : kinds[0] === "video"
                        ? t("settings.storage.impactVideo")
                        : t("settings.storage.impactRaw");
                  return (
                    <article className="task6-storage-row" key={run.run_ref}>
                      <div>
                        <strong>{run.scenario ?? t("settings.storage.unknownScenario")}</strong>
                        <p>{facts.join(" · ")}</p>
                      </div>
                      <div className="task6-inline-actions">
                        <Button
                          onClick={() => void reveal(
                            run.video_artifact_ref
                              ? { kind: "run_video", run_id: run.id }
                              : { kind: "run_raw", run_id: run.id },
                          )}
                          size="compact"
                          variant="ghost"
                        >
                          {t("settings.storage.openLocation")}
                        </Button>
                        <Button
                          className="task6-btn-danger-ghost"
                          onClick={() => ask(removalTitle, removalImpact, async () => {
                            for (const kind of kinds) await removeRunEvidence(run.id, kind);
                          })}
                          size="compact"
                          variant="ghost"
                        >
                          {t("settings.storage.remove")}
                        </Button>
                      </div>
                    </article>
                  );
                })}
                {sortedIncomplete.map((item) => {
                  const facts = [formatBytes(item.size_bytes)];
                  const dateText = formatDay(item.created_at);
                  if (dateText) facts.push(dateText);
                  facts.push(incompleteReasonLabel(item.reason));
                  return (
                    <article className="task6-storage-row" key={item.item_ref}>
                      <div>
                        <strong>{t("settings.storage.incomplete")}</strong>
                        <p>{facts.join(" · ")}</p>
                      </div>
                      <div className="task6-inline-actions">
                        <Button
                          onClick={() => void reveal({ kind: "incomplete_capture", item_ref: item.item_ref })}
                          size="compact"
                          variant="ghost"
                        >
                          {t("settings.storage.openLocation")}
                        </Button>
                        <Button
                          className="task6-btn-danger-ghost"
                          disabled={!item.removable}
                          onClick={() => ask(t("settings.storage.removeIncompleteTitle"), item.impact.message, async () => { await removeIncompleteCapture(item.item_ref); })}
                          size="compact"
                          variant="ghost"
                        >
                          {t("settings.storage.remove")}
                        </Button>
                      </div>
                    </article>
                  );
                })}
                {desktop && cleanupRows.length === 0 && incomplete.length === 0 ? (
                  <p className="task6-muted">{t("settings.storage.emptyCleanup")}</p>
                ) : null}
              </div>
            </Panel>
          </div>
        </section>
        </div>
      </div>

      <Dialog
        footer={<><Button onClick={() => setConfirmAction(null)} variant="secondary">{t("settings.dialog.cancel")}</Button><Button onClick={() => void confirm()} variant="danger">{t("settings.dialog.confirm")}</Button></>}
        onClose={() => setConfirmAction(null)}
        open={Boolean(confirmAction)}
        title={confirmAction?.title ?? t("settings.dialog.confirmTitle")}
      >
        <p>{confirmAction?.impact}</p>
      </Dialog>
      {feedback ? <Toast onClose={() => setFeedback(null)}>{feedback}</Toast> : null}
    </div>
  );
}
