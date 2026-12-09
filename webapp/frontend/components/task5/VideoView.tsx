"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getAnalysisEvidenceSegments, getAnalysisVideoBlob } from "@/lib/api";
import { projectCoachTimepoints } from "@/lib/coach-timepoints";
import type { AnalysisWorkspacePresentation } from "@/lib/contracts";
import { getManagedVideoUrl, isDesktopRuntime } from "@/lib/desktop";
import {
  projectEvidenceSegmentButtons,
  projectPeakFallbackButtons,
  projectTimelineMarkers,
  type SegmentButton,
} from "@/lib/metric-format";
import { formatTimecode, formatTimecodeRange } from "@/lib/rich-text";
import {
  clampPlaybackTimeMs,
  COACH_TIMEPOINT_PREROLL_MS,
  coachTimepointPlaybackStartMs,
  playbackShortcutDirection,
  PLAYBACK_SHORTCUT_STEP_MS,
} from "@/lib/video-playback";
import type { FrontendEvidenceSegmentsV1 } from "@/lib/types";
import { useT } from "@/lib/i18n";
import { Button, Empty, Loading, Notice } from "@/ui/primitives";

import styles from "./task5.module.css";

type EvidenceSegmentsState =
  | { status: "loading" }
  | { status: "loaded"; payload: FrontendEvidenceSegmentsV1 }
  | { status: "failed"; reason: string };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const FRAME_STEP_FALLBACK_MS = 33;
const FRAME_COARSE_FACTOR = 2;
const LONG_STEP_MS = 5000;
const HOLD_DELAY_MS = 350;
const HOLD_REPEAT_MS = 180;
const SPEED_STEPS = [0.25, 0.5, 1];
const ARRIVE_FLASH_MS = 900;
const MIN_BAND_WIDTH_PERCENT = 2;

export function VideoView({
  analysisId,
  coachMessages = [],
  currentTimeMs,
  jumpTarget = null,
  onCurrentTimeChange,
  presentation,
}: {
  analysisId: number;
  coachMessages?: ReadonlyArray<string>;
  currentTimeMs: number;
  jumpTarget?: { seq: number; ms: number } | null;
  onCurrentTimeChange: (timeMs: number) => void;
  presentation: AnalysisWorkspacePresentation;
}) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const objectUrlRef = useRef<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(presentation.video.kind === "seekable");
  const [loadFailed, setLoadFailed] = useState(false);
  const [durationMs, setDurationMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [stageRatio, setStageRatio] = useState<number | null>(null);
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const frameStepRef = useRef(FRAME_STEP_FALLBACK_MS);
  const fpsSampledRef = useRef(false);
  const holdDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdRepeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const holdingLongRef = useRef(false);
  const arriveClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [arriveSeq, setArriveSeq] = useState(0);
  const [arriveActive, setArriveActive] = useState(false);
  const lastAudibleVolumeRef = useRef(1);

  const [evidenceSegments, setEvidenceSegments] = useState<EvidenceSegmentsState>({ status: "loading" });
  const [loopTarget, setLoopTarget] = useState<SegmentButton | null>(null);
  const loopRef = useRef<SegmentButton | null>(null);

  useEffect(() => {
    loopRef.current = null;
    setLoopTarget(null);
    setEvidenceSegments({ status: "loading" });
    let cancelled = false;
    getAnalysisEvidenceSegments(analysisId)
      .then((payload) => {
        if (!cancelled) setEvidenceSegments({ status: "loaded", payload });
      }).catch((error: unknown) => {
        if (!cancelled) {
          setEvidenceSegments({
            status: "failed",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [analysisId]);

  const loadEvidence = useCallback(async () => {
    if (presentation.video.kind === "native-only") return;
    setLoading(true);
    setLoadFailed(false);
    setStageRatio(null);
    if (presentation.video.kind !== "seekable") {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      setVideoUrl(null);
      setLoading(false);
      return;
    }
    try {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      if (isDesktopRuntime()) {
        setVideoUrl(await getManagedVideoUrl(analysisId));
      } else {
        const objectUrl = URL.createObjectURL(await getAnalysisVideoBlob(analysisId));
        objectUrlRef.current = objectUrl;
        setVideoUrl(objectUrl);
      }
    } catch {
      setVideoUrl(null);
      setLoadFailed(true);
      setLoading(false);
      return;
    }
    setLoading(false);
  }, [analysisId, presentation.video.kind]);

  useEffect(() => {
    void loadEvidence();
  }, [loadEvidence]);

  useEffect(() => () => {
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (video) video.playbackRate = speed;
  }, [speed, videoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
  }, [muted, volume, videoUrl]);

  const timelineMax = Math.max(durationMs, 1);

  const timelineMarkers = useMemo(
    () => evidenceSegments.status === "loaded"
      ? projectTimelineMarkers(presentation.timeline, evidenceSegments.payload.replay_window_ms)
      : [],
    [presentation.timeline, evidenceSegments],
  );
  const markerPercent = (timeMs: number) =>
    clamp((timeMs / timelineMax) * 100, 0, 100);

  const coachTimepoints = useMemo(
    () => projectCoachTimepoints(coachMessages, {
      maxMs: durationMs > 0 ? timelineMax : undefined,
    }),
    [coachMessages, durationMs, timelineMax],
  );

  const signalSegmentButtons = useMemo(() => {
    if (evidenceSegments.status === "loading") return [];
    const projected = evidenceSegments.status === "loaded"
      ? projectEvidenceSegmentButtons(evidenceSegments.payload, {
        maxMs: durationMs > 0 ? timelineMax : undefined,
      })
      : [];
    if (projected.length > 0) return projected;
    return projectPeakFallbackButtons(timelineMarkers, {
      maxMs: durationMs > 0 ? timelineMax : undefined,
    });
  }, [evidenceSegments, timelineMarkers, durationMs, timelineMax]);
  const evidenceReadError = evidenceSegments.status === "failed" ? evidenceSegments.reason : null;

  const seek = (timeMs: number) => {
    const video = videoRef.current;
    const mediaDurationMs = video && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration * 1000
      : durationMs > 0 ? timelineMax : null;
    const next = clampPlaybackTimeMs(timeMs, mediaDurationMs);
    onCurrentTimeChange(next);
    if (video) video.currentTime = next / 1000;
  };

  const seekAndArrive = (timeMs: number, play = false) => {
    const video = videoRef.current;
    if (!video) return;
    const nextMs = clampPlaybackTimeMs(timeMs, durationMs > 0 ? timelineMax : null);
    video.currentTime = nextMs / 1000;
    onCurrentTimeChange(nextMs);
    if (play) {
      if (video.paused) void video.play();
    } else if (!video.paused) {
      video.pause();
    }
    setArriveActive(true);
    setArriveSeq((seq) => seq + 1);
    if (arriveClearRef.current) clearTimeout(arriveClearRef.current);
    arriveClearRef.current = setTimeout(() => setArriveActive(false), ARRIVE_FLASH_MS);
  };

  const seekCoachTimepoint = (timeMs: number) => {
    exitSignalLoop();
    seekAndArrive(coachTimepointPlaybackStartMs(timeMs, durationMs > 0 ? timelineMax : null), true);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play();
    } else {
      video.pause();
    }
  };

  const exitSignalLoop = useCallback(() => {
    loopRef.current = null;
    setLoopTarget(null);
  }, []);

  const toggleSignalLoop = (segment: SegmentButton) => {
    const video = videoRef.current;
    if (!video) return;
    if (loopRef.current?.id === segment.id) {
      exitSignalLoop();
      return;
    }
    loopRef.current = segment;
    setLoopTarget(segment);
    seek(segment.startMs);
    if (video.paused) void video.play();
  };

  const stepFrame = (direction: number, coarse: boolean) => {
    const video = videoRef.current;
    if (!video) return;
    seek((video.currentTime * 1000) + direction * frameStepRef.current * (coarse ? FRAME_COARSE_FACTOR : 1));
  };

  const stepLong = (direction: number) => {
    const video = videoRef.current;
    if (!video) return;
    seek((video.currentTime * 1000) + direction * LONG_STEP_MS);
  };

  const stepFrameRef = useRef(stepFrame);
  stepFrameRef.current = stepFrame;

  const clearHoldJump = useCallback(() => {
    if (holdDelayRef.current) {
      clearTimeout(holdDelayRef.current);
      holdDelayRef.current = null;
    }
    if (holdRepeatRef.current) {
      clearInterval(holdRepeatRef.current);
      holdRepeatRef.current = null;
    }
    holdingLongRef.current = false;
  }, []);

  useEffect(() => () => {
    clearHoldJump();
    if (arriveClearRef.current) clearTimeout(arriveClearRef.current);
  }, [clearHoldJump]);

  const beginHoldJump = (direction: number) => {
    clearHoldJump();
    holdDelayRef.current = setTimeout(() => {
      holdingLongRef.current = true;
      stepLong(direction);
      holdRepeatRef.current = setInterval(() => stepLong(direction), HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const cycleSpeed = () => {
    setSpeed((current) => {
      const index = SPEED_STEPS.indexOf(current);
      return SPEED_STEPS[(index + 1) % SPEED_STEPS.length] ?? SPEED_STEPS[0];
    });
  };

  const setPlayerVolume = (nextVolume: number) => {
    const next = clamp(nextVolume, 0, 1);
    setVolume(next);
    if (next > 0) {
      lastAudibleVolumeRef.current = next;
      setMuted(false);
    } else {
      setMuted(true);
    }
  };

  const toggleMute = () => {
    if (muted || volume === 0) {
      setVolume(lastAudibleVolumeRef.current);
      setMuted(false);
      return;
    }
    lastAudibleVolumeRef.current = volume;
    setMuted(true);
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video || currentTimeMs <= 0 || Math.abs(video.currentTime * 1000 - currentTimeMs) < 250) return;
    video.currentTime = currentTimeMs / 1000;
  }, [currentTimeMs, videoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    frameStepRef.current = FRAME_STEP_FALLBACK_MS;
    fpsSampledRef.current = false;
    let sampleTimer: ReturnType<typeof setTimeout> | null = null;
    const estimateFrameStep = () => {
      if (fpsSampledRef.current || typeof video.getVideoPlaybackQuality !== "function") return;
      fpsSampledRef.current = true;
      const base = video.getVideoPlaybackQuality();
      const baseAt = performance.now();
      sampleTimer = setTimeout(() => {
        sampleTimer = null;
        const elapsed = performance.now() - baseAt;
        const frames = video.getVideoPlaybackQuality().totalVideoFrames - base.totalVideoFrames;
        if (!video.paused && elapsed >= 300 && frames > 0) {
          const fps = (frames * 1000) / elapsed;
          if (fps >= 8 && fps <= 120) {
            frameStepRef.current = clamp(Math.round(1000 / fps), 4, 120);
          }
        }
      }, 600);
    };
    const onPlay = () => {
      setIsPlaying(true);
      estimateFrameStep();
    };
    const onPause = () => {
      setIsPlaying(false);
      loopRef.current = null;
      setLoopTarget(null);
    };
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    return () => {
      if (sampleTimer) clearTimeout(sampleTimer);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
    };
  }, [videoUrl]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "," && event.key !== ".") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        const textEntry =
          tag === "TEXTAREA"
          || tag === "SELECT"
          || target.isContentEditable
          || (tag === "INPUT" && (target as HTMLInputElement).type !== "range");
        if (textEntry) return;
      }
      event.preventDefault();
      stepFrameRef.current(event.key === "," ? -1 : 1, event.shiftKey);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const direction = playbackShortcutDirection(event.key);
      if (direction === null || !isPlaying) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
      const textEntry =
        tag === "INPUT"
        || tag === "TEXTAREA"
        || tag === "SELECT"
        || target.isContentEditable;
      if (textEntry) return;
      }
      const video = videoRef.current;
      if (!video || video.paused || video.getClientRects().length === 0) return;
      event.preventDefault();
      seek((video.currentTime * 1000) + direction * PLAYBACK_SHORTCUT_STEP_MS);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isPlaying, durationMs, timelineMax, onCurrentTimeChange]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!loopRef.current) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        const textEntry =
          tag === "TEXTAREA"
          || tag === "SELECT"
          || target.isContentEditable
          || (tag === "INPUT" && (target as HTMLInputElement).type !== "range");
        if (textEntry) return;
      }
      exitSignalLoop();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [exitSignalLoop]);

  useEffect(() => {
    if (!jumpTarget) return;
    const video = videoRef.current;
    if (!video) return;
    const mediaDurationMs = Number.isFinite(video.duration) && video.duration > 0
      ? video.duration * 1000
      : durationMs > 0 ? timelineMax : null;
    if (mediaDurationMs === null) return;
    const startMs = coachTimepointPlaybackStartMs(jumpTarget.ms, mediaDurationMs);
    video.currentTime = startMs / 1000;
    onCurrentTimeChange(startMs);
    if (video.paused) void video.play();
    setArriveActive(true);
    setArriveSeq((seq) => seq + 1);
    if (arriveClearRef.current) clearTimeout(arriveClearRef.current);
    arriveClearRef.current = setTimeout(() => setArriveActive(false), ARRIVE_FLASH_MS);
  }, [jumpTarget, videoUrl, durationMs, onCurrentTimeChange]);

  if (presentation.video.kind === "native-only") {
    return (
      <div className={styles.videoView}>
        <Empty title={t("analysis.video.noEvidenceTitle")}>
          {t("analysis.video.noEvidenceBody")}
        </Empty>
      </div>
    );
  }

  if (presentation.video.kind === "unavailable") {
    if (presentation.family.status === "supported") {
      return (
        <div className={styles.videoView}>
          <Notice tone="warning" title={t("analysis.video.unavailableTitle")}>
            {t("analysis.video.unavailableBody")}
          </Notice>
          <Button onClick={() => void loadEvidence()} variant="secondary">{t("analysis.video.retryEvidence")}</Button>
        </div>
      );
    }
    return (
      <div className={styles.videoView}>
        <Empty title={t("analysis.video.inputOnlyTitle")}>
          {t("analysis.video.inputOnlyBody")}
        </Empty>
      </div>
    );
  }

  if (loading) return <Loading>{t("analysis.video.loading")}</Loading>;

  if (loadFailed || !videoUrl) {
    return (
      <div className={styles.videoView}>
        <Notice tone="warning" title={t("analysis.video.unavailableTitle")}>
          {t("analysis.video.unavailableBody")}
        </Notice>
        <Button onClick={() => void loadEvidence()} variant="secondary">{t("analysis.video.retryEvidence")}</Button>
      </div>
    );
  }

  const progress = timelineMax > 0 ? (currentTimeMs / timelineMax) * 100 : 0;
  const cursorLeft = timelineMax > 0 ? (currentTimeMs / timelineMax) * 100 : 0;
  const bandStartPercent = loopTarget ? clamp((loopTarget.startMs / timelineMax) * 100, 0, 100) : 0;
  const bandWidthPercent = loopTarget
    ? Math.max(
      clamp(((loopTarget.endMs - loopTarget.startMs) / timelineMax) * 100, 0, 100),
      MIN_BAND_WIDTH_PERCENT,
    )
    : 0;
  const timeText = `${formatRelativeTime(currentTimeMs)} / ${formatRelativeTime(timelineMax)}`;
  const audibleVolume = muted ? 0 : volume;
  const volumePercent = Math.round(audibleVolume * 100);
  const volumeIcon = volumePercent === 0 ? "\u{1F507}\uFE0E" : volumePercent < 50 ? "\u{1F509}\uFE0E" : "\u{1F50A}\uFE0E";

  return (
    <div className={styles.videoView}>
      <section
        aria-label={t("analysis.video.playerAria")}
        className={styles.playerStage}
        style={stageRatio ? { aspectRatio: String(stageRatio) } : undefined}
      >
        <video
          className={styles.video}
          onLoadedMetadata={(event) => {
            const v = event.currentTarget;
            if (v.videoWidth > 0 && v.videoHeight > 0) setStageRatio(v.videoWidth / v.videoHeight);
          }}
          onDurationChange={(event) => setDurationMs(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration * 1000 : 0)}
          onError={() => {
            setVideoUrl(null);
            setLoadFailed(true);
          }}
          onTimeUpdate={(event) => {
            const ms = event.currentTarget.currentTime * 1000;
            const active = loopRef.current;
            if (active && ms >= active.endMs) {
              event.currentTarget.currentTime = active.startMs / 1000;
              onCurrentTimeChange(active.startMs);
              return;
            }
            onCurrentTimeChange(ms);
          }}
          preload="metadata"
          ref={videoRef}
          src={videoUrl}
        />
      </section>

      <div className={styles.playerBar}>
        <button
          aria-label={t("analysis.video.stepBackAria")}
          className={styles.playerBarBtn}
          onBlur={clearHoldJump}
          onClick={() => {
            if (holdingLongRef.current) return;
            stepFrame(-1, false);
          }}
          onPointerCancel={clearHoldJump}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            beginHoldJump(-1);
          }}
          onPointerLeave={clearHoldJump}
          onPointerUp={clearHoldJump}
          title={t("analysis.video.stepBackTitle")}
          type="button"
        >⏮</button>
        <button className={styles.playerBarBtn} onClick={togglePlay} type="button">{isPlaying ? "⏸" : "▶"}</button>
        <button
          aria-label={t("analysis.video.stepForwardAria")}
          className={styles.playerBarBtn}
          onBlur={clearHoldJump}
          onClick={() => {
            if (holdingLongRef.current) return;
            stepFrame(1, false);
          }}
          onPointerCancel={clearHoldJump}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            beginHoldJump(1);
          }}
          onPointerLeave={clearHoldJump}
          onPointerUp={clearHoldJump}
          title={t("analysis.video.stepForwardTitle")}
          type="button"
        >⏭</button>
        <span className={styles.playerBarTime}>{timeText}</span>
        <span className={styles.seekShortcutHint}>
          {t("analysis.video.seekShortcutHint", { seconds: PLAYBACK_SHORTCUT_STEP_MS / 1000 })}
        </span>
        <div className={styles.playerBarSpacer} />
        <button
          aria-label={t("analysis.video.speedAria", { speed })}
          className={styles.playerBarBtn}
          data-active={speed !== 1 || undefined}
          onClick={cycleSpeed}
          title={t("analysis.video.speedTitle")}
          type="button"
        >
          {speed}×
        </button>
        <div className={styles.volumeControl}>
          <button
            aria-label={muted ? t("analysis.video.unmute") : t("analysis.video.mute")}
            aria-pressed={muted}
            className={styles.playerBarBtn}
            onClick={toggleMute}
            title={muted ? t("analysis.video.unmute") : t("analysis.video.mute")}
            type="button"
          >
            <span aria-hidden="true" className={styles.volumeIcon}>{volumeIcon}</span>
          </button>
          <div className={styles.volumePopover}>
            <input
              aria-label={t("analysis.video.volumeAria")}
              aria-orientation="vertical"
              className={styles.volumeSlider}
              max="100"
              min="0"
              onChange={(event) => setPlayerVolume(Number(event.currentTarget.value) / 100)}
              step="1"
              type="range"
              value={volumePercent}
            />
            <output className={styles.volumeValue}>{volumePercent}%</output>
          </div>
        </div>
        <button className={styles.playerBarBtn} onClick={() => {
          const video = videoRef.current;
          if (video) {
            if (document.fullscreenElement) {
              void document.exitFullscreen();
            } else {
              void video.requestFullscreen();
            }
          }
        }} type="button">⛶</button>
      </div>

      <section className={styles.timelineSection} aria-label={t("analysis.video.timelineAria")}>
        <div className={styles.timeline}>
          <div className={styles.timelineTrack} />
          <div
            className={styles.timelineProgress}
            style={{ width: `calc((100% - 20px) * ${(progress / 100).toFixed(6)})` }}
          />
          {loopTarget ? (
            <div aria-hidden="true" className={styles.timelineBandLayer}>
              <div
                className={styles.timelineBand}
                style={{
                  insetInlineStart: `${bandStartPercent}%`,
                  width: `${bandWidthPercent}%`,
                }}
              >
                <span className={styles.timelineBandLabel}>
                  {`${formatRelativeTime(loopTarget.startMs)} – ${formatRelativeTime(loopTarget.endMs)}`}
                </span>
              </div>
            </div>
          ) : null}
          {timelineMarkers.length > 0 ? (
            <div aria-hidden="true" className={styles.timelineMarkers}>
              {timelineMarkers.map((marker, index) => (
                <span
                  className={styles.timelineMarker}
                  data-event={marker.type}
                  key={`${marker.type}-${marker.timeMs}-${index}`}
                  style={{ insetInlineStart: `${markerPercent(marker.timeMs)}%` }}
                />
              ))}
            </div>
          ) : null}
          <div
            className={styles.timelineCursor}
            data-arrive={arriveActive ? "true" : undefined}
            key={`cursor-${arriveSeq}`}
            style={{ insetInlineStart: `calc(10px + (100% - 20px) * ${(cursorLeft / 100).toFixed(6)})` }}
          />
          <input
            aria-label={t("analysis.video.timelineAria")}
            className={styles.timelineInput}
            max={timelineMax}
            min={0}
            onChange={(event) => {
              exitSignalLoop();
              seek(Number(event.currentTarget.value));
            }}
            step={10}
            type="range"
            value={clamp(currentTimeMs, 0, timelineMax)}
          />
          {timelineMarkers.length > 0 ? (
            <div className={styles.timelineMarkerLayer}>
              {timelineMarkers.map((marker, index) => {
                const tip = `${formatRelativeTime(marker.timeMs)} ${marker.label}`;
                return (
                  <button
                    aria-label={tip}
                    className={styles.timelineMarkerHit}
                    data-event={marker.type}
                    key={`hit-${marker.type}-${marker.timeMs}-${index}`}
                    onClick={() => seekAndArrive(marker.timeMs)}
                    style={{ insetInlineStart: `${markerPercent(marker.timeMs)}%` }}
                    type="button"
                  >
                    <span aria-hidden="true" className={styles.markerTip} role="tooltip">{tip}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <span className={styles.timelineTimeLeft}>{formatRelativeTime(0)}</span>
          <span className={styles.timelineTimeRight}>{formatRelativeTime(timelineMax)}</span>
        </div>
      </section>

      {evidenceReadError !== null ? (
        <Notice
          aria-live="polite"
          data-evidence-source="peak-fallback"
          role="status"
          title={t("analysis.video.evidenceFallbackTitle")}
          tone="warning"
        >
          {t("analysis.video.evidenceFallback", { reason: evidenceReadError })}
        </Notice>
      ) : null}
      {coachTimepoints.length > 0 ? (
        <section aria-label={t("analysis.video.replaySectionAria")} className={styles.signalSection}>
          <div className={styles.signalRow}>
            {coachTimepoints.map((point) => (
              <button
                aria-label={t("analysis.video.replayAria", { time: formatTimecode(point.timeMs / 1000), label: point.label })}
                className={styles.signalButton}
                key={point.id}
                onClick={() => seekCoachTimepoint(point.timeMs)}
                title={t("analysis.video.replayTitle", { seconds: COACH_TIMEPOINT_PREROLL_MS / 1000 })}
                type="button"
              >
                <span className={styles.signalButtonRange}>{formatTimecode(point.timeMs / 1000)}</span>
                {` ${point.label}`}
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {signalSegmentButtons.length > 0 && (coachTimepoints.length === 0 || evidenceReadError !== null) ? (
        <section
          aria-label={t(evidenceReadError !== null ? "analysis.video.fallbackLoopSectionAria" : "analysis.video.loopSectionAria")}
          className={styles.signalSection}
        >
          <div className={styles.signalRow}>
            {signalSegmentButtons.map((segment) => {
              const active = loopTarget?.id === segment.id;
              return (
                <button
                  aria-label={t("analysis.video.loopAria", { range: formatTimecodeRange(segment.startMs / 1000, segment.endMs / 1000), label: segment.kindLabel })}
                  aria-pressed={active}
                  className={styles.signalButton}
                  data-active={active || undefined}
                  key={segment.id}
                  onClick={() => toggleSignalLoop(segment)}
                  title={t("analysis.video.loopTitle")}
                  type="button"
                >
                  <span className={styles.signalButtonRange}>
                    {formatTimecodeRange(segment.startMs / 1000, segment.endMs / 1000)}
                  </span>
                  {` ${segment.kindLabel}`}
                </button>
              );
            })}
          </div>
          {loopTarget ? (
            <div aria-label={t("analysis.video.speedDockAria")} className={styles.speedDock} role="group">
              {SPEED_STEPS.map((step) => (
                <button
                  aria-label={t("analysis.video.speedStepAria", { step })}
                  aria-pressed={speed === step}
                  className={`${styles.playerBarBtn} ${styles.speedDockBtn}`}
                  data-active={speed === step || undefined}
                  key={step}
                  onClick={() => setSpeed(step)}
                  title={t("analysis.video.speedStepTitle", { step })}
                  type="button"
                >
                  {step}×
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function formatRelativeTime(value: number): string {
  const totalSeconds = Math.max(0, value) / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${seconds.toFixed(1).padStart(4, "0")}`;
}
