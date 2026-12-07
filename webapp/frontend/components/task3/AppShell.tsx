"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import {
  createCoachAgentRun,
  createCoachSession,
  createIntroSession,
  deleteCoachSession,
  getDefaultProviderStatus,
  getIntroSession,
  getProductState,
  listCoachSessions,
  listProviderProfiles,
  updateCoachSession,
} from "@/lib/api";
import {
  ANALYSIS_AUTO_TEACH_EVENT,
  COACH_SESSION_UPDATED_EVENT,
  MEMBER_EXCHANGED_EVENT,
  TRIAL_QUESTION_ANSWERED_EVENT,
  buildAnalysisAutoTeachContent,
  markAnalysisAutoTaught,
  readAutoTaughtAnalyses,
  readLastCoachSessionId,
  writeLastCoachSessionId,
} from "@/lib/contracts";
import { isDesktopRuntime, setDesktopCaptureEnabled } from "@/lib/desktop";
import { logFrontendError } from "@/lib/frontend-log";
import { setCoachRunActive, useCoachRunActive } from "@/lib/coach-run-activity";
import { useT } from "@/lib/i18n";
import { memberChipView } from "@/lib/member";
import { setActiveConnectionProfile, useProviderConnectionFailed } from "@/lib/provider-connection";
import { OFFICIAL_RELAY_PROVIDER_ID } from "@/lib/provider-helpers";
import { notifyMemberStateChanged, useMemberState } from "@/lib/member-state";
import { useMemberDeepLinks } from "@/lib/member-deeplink";
import { flushPendingTrialEvents, parseTrialState, reportTrialEvent, setActiveTrialState } from "@/lib/trial";
import { triggerIntroSession } from "@/lib/intro-session";
import {
  findReleaseEntry,
  readReleaseNoticeSeen,
  shouldShowReleaseNotice,
  writeReleaseNoticeSeen,
  type ReleaseNoticeEntry,
} from "@/lib/release-notice";
import { readOnboardingCompletedFlag, writeOnboardingCompletedFlag } from "@/lib/onboarding-cache";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { CoachAgentRunV1, CoachSessionOut, ProviderProfileState } from "@/lib/types";
import { checkForDesktopUpdate, type DesktopUpdate } from "@/lib/updater";
import { ErrorBoundary } from "@/components/task3/ErrorBoundary";
import { CoachConnectionDot } from "@/components/task3/CoachConnectionDot";
import { MemberCenter } from "@/components/task3/MemberCenter";
import { ReleaseNoticeCard } from "@/components/task3/ReleaseNoticeCard";
import { CoachPanel } from "@/components/task6/CoachPanel";
import { CoachVideoPane, invalidateAnalysisPresentationCache } from "@/components/task7/CoachVideoPane";
import SessionRail, { NEW_SESSION_TITLE, type SessionRailSession } from "@/components/task7/SessionRail";
import { startWindowDragging, startWindowDraggingOnBackground, TauriWindowControls } from "@/components/task3/TauriWindowControls";
import { UpdatePrompt } from "@/components/task3/UpdatePrompt";
import { Toast, useAnimatedPresence } from "@/ui/primitives";

type CoachCapability = "loading" | ProviderProfileState | "unavailable";
type CoachVideoTarget = { analysisRef: string; timeMs?: number; seq: number };

const CAPTURE_RESTORE_MAX_ATTEMPTS = 10;
const CAPTURE_RESTORE_FIRST_DELAY_MS = 1_000;
const CAPTURE_RESTORE_MAX_DELAY_MS = 30_000;

const TRIAL_WELCOMED_KEY = "aiming-cookie.trial.welcomed";

const STARTUP_ROUTE_MAX_ATTEMPTS = 10;
const STARTUP_ROUTE_FIRST_DELAY_MS = 1_000;
const STARTUP_ROUTE_MAX_DELAY_MS = 30_000;
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

let startupRoutePredicted = false;

function parseSessionId(raw: string | null): number | null {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return null;
  return Number(raw);
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const t = useT();
  const shellHidden = pathname.startsWith("/onboarding");
  const coachWorkspaceRoute = pathname === "/" || pathname === "/s" || pathname === "/s/";
  const settingsRoute = pathname.startsWith("/settings");
  const historyRoute = pathname.startsWith("/history");
  const memberCenterRoute = pathname.startsWith("/account");
  const [capability, setCapability] = useState<CoachCapability>("loading");
  const [startupRouteResolved, setStartupRouteResolved] = useState(false);
  const member = useMemberState();
  const [provider, setProvider] = useState<{ id: number; name: string } | null>(null);
  const providerName = provider?.name ?? null;
  const providerFailed = useProviderConnectionFailed(provider?.id ?? null);
  const [hasUserProvider, setHasUserProvider] = useState(false);
  const [onboardingResolved, setOnboardingResolved] = useState(false);
  const [coachSessions, setCoachSessions] = useState<SessionRailSession[]>([]);
  const [selectedCoachSessionId, setSelectedCoachSessionId] = useState<number | null>(null);
  const hasRestoredLastSessionRef = useRef(false);
  const [draftSession, setDraftSession] = useState(false);
  const [handoverSessionId, setHandoverSessionId] = useState<number | null>(null);
  const [videoTarget, setVideoTarget] = useState<CoachVideoTarget | null>(null);
  const [coachAssistantTexts, setCoachAssistantTexts] = useState<ReadonlyArray<string>>([]);
  const handleCoachMessagesChange = useCallback((texts: ReadonlyArray<string>) => {
    setCoachAssistantTexts((current) =>
      current.length === texts.length && current.every((text, index) => text === texts[index])
        ? current
        : texts);
  }, []);
  const [videoClosing, setVideoClosing] = useState(false);
  const videoCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoSeqRef = useRef(0);
  const openVideoPane = (analysisRef: string, timeMs?: number) => {
    if (videoCloseTimerRef.current) {
      clearTimeout(videoCloseTimerRef.current);
      videoCloseTimerRef.current = null;
    }
    setVideoClosing(false);
    setVideoTarget({ analysisRef, seq: (videoSeqRef.current += 1), timeMs });
  };
  const closeVideoPane = () => {
    if (!videoTarget || videoClosing) return;
    setVideoClosing(true);
    videoCloseTimerRef.current = setTimeout(() => {
      videoCloseTimerRef.current = null;
      setVideoTarget(null);
      setVideoClosing(false);
    }, 340);
  };
  const VIDEO_SPLIT_MIN = 380;
  const VIDEO_SPLIT_KEY = "aiming-cookie.video-split-width";
  const coachViewRef = useRef<HTMLDivElement | null>(null);
  const [conversationWidth, setConversationWidth] = useState<number | null>(null);
  useEffect(() => {
    const stored = Number(window.localStorage.getItem(VIDEO_SPLIT_KEY));
    if (Number.isFinite(stored) && stored >= VIDEO_SPLIT_MIN) setConversationWidth(stored);
  }, []);
  const startSplitDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const view = coachViewRef.current;
    if (!view) return;
    const viewRect = view.getBoundingClientRect();
    const clampWidth = (px: number) =>
      Math.round(Math.min(viewRect.width - VIDEO_SPLIT_MIN, Math.max(VIDEO_SPLIT_MIN, px)));
    view.dataset.splitDragging = "true";
    const onMove = (move: PointerEvent) => {
      setConversationWidth(clampWidth(viewRect.right - move.clientX));
    };
    const onUp = (up: PointerEvent) => {
      const final = clampWidth(viewRect.right - up.clientX);
      setConversationWidth(final);
      window.localStorage.setItem(VIDEO_SPLIT_KEY, String(final));
      cleanup();
    };
    const onCancel = () => {
      cleanup();
    };
    const cleanup = () => {
      delete view.dataset.splitDragging;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };
  const [sessionFeedback, setSessionFeedback] = useState<{ text: string; seq: number } | null>(null);
  const sessionFeedbackSeqRef = useRef(0);
  const notifySessionFeedback = useCallback((message: string) => {
    sessionFeedbackSeqRef.current += 1;
    const seq = sessionFeedbackSeqRef.current;
    setSessionFeedback({ text: message, seq });
  }, []);
  const [softStartRun, setSoftStartRun] = useState<CoachAgentRunV1 | null>(null);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdate | null>(null);
  const [releaseNotice, setReleaseNotice] = useState<{ entry: ReleaseNoticeEntry; version: string } | null>(null);
  const settingsChildrenRef = useRef<ReactNode>(null);
  const settingsPresence = useAnimatedPresence(settingsRoute, 160);
  const pageRoute = historyRoute || memberCenterRoute;
  const pagePresence = useAnimatedPresence(pageRoute, 160);
  const startupPending = coachWorkspaceRoute && !startupRouteResolved;
  const showSessionRail = !shellHidden && !settingsRoute && !startupPending;
  const keepSessionRailMounted = !shellHidden && !startupPending;
  const routeSessionId = parseSessionId(searchParams.get("sessionId"));
  if (settingsRoute) settingsChildrenRef.current = children;
  const settingsOverlayChildren = settingsRoute ? children : settingsChildrenRef.current;
  const settingsOverlayVisible = (settingsRoute || settingsPresence.present) && settingsOverlayChildren !== null;

  useIsoLayoutEffect(() => {
    if (!coachWorkspaceRoute || startupRouteResolved || startupRoutePredicted) return;
    if (readOnboardingCompletedFlag() !== false) return;
    startupRoutePredicted = true;
    router.replace("/onboarding");
  }, [coachWorkspaceRoute, router, startupRouteResolved]);

  useEffect(() => {
    if (!coachWorkspaceRoute) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const resolve = (attempt: number): void => {
      void getProductState()
        .then(async (state) => {
          if (cancelled) return;
          if (state.availability === "available") {
            writeOnboardingCompletedFlag(state.onboarding_completed === true);
          }
          if (state.availability === "available" && state.onboarding_completed !== true) {
            router.replace("/onboarding");
            return;
          }
          setOnboardingResolved(state.onboarding_completed === true);
          setStartupRouteResolved(true);
        })
        .catch((error) => {
          if (cancelled) return;
          if (attempt + 1 >= STARTUP_ROUTE_MAX_ATTEMPTS) {
            const detail = error instanceof Error ? error.message : String(error);
            console.warn(`[appshell] getProductState failed ${STARTUP_ROUTE_MAX_ATTEMPTS} times; proceeding with the default route: ${detail}`);
            logFrontendError("startup-route", `getProductState failed ${STARTUP_ROUTE_MAX_ATTEMPTS} times; proceeding: ${detail}`);
            setStartupRouteResolved(true);
            return;
          }
          timer = setTimeout(
            () => resolve(attempt + 1),
            Math.min(STARTUP_ROUTE_FIRST_DELAY_MS * 2 ** attempt, STARTUP_ROUTE_MAX_DELAY_MS),
          );
        });
    };
    resolve(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [coachWorkspaceRoute, router]);

  useEffect(() => {
    if (!coachWorkspaceRoute || !isDesktopRuntime()) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const restore = async (attempt: number): Promise<void> => {
      try {
        const state = await getProductState();
        if (cancelled) return;
        // 与启动路由同一门控：未完成 onboarding 明确无需恢复，立即停止。
        if (state.availability === "available" && state.onboarding_completed !== true) return;
        await setDesktopCaptureEnabled(true);
        return;
      } catch {
        if (cancelled) return;
        if (attempt + 1 >= CAPTURE_RESTORE_MAX_ATTEMPTS) return;
        timer = setTimeout(
          () => void restore(attempt + 1),
          Math.min(CAPTURE_RESTORE_FIRST_DELAY_MS * 2 ** attempt, CAPTURE_RESTORE_MAX_DELAY_MS),
        );
      }
    };
    void restore(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [coachWorkspaceRoute]);

  useEffect(() => {
    if (!isDesktopRuntime()) return undefined;
    const root = document.documentElement;
    root.classList.add("ac-window-rounded");
    const win = getCurrentWindow();
    let disposed = false;
    const syncMaximized = async () => {
      try {
        const maximized = await win.isMaximized();
        if (!disposed) root.classList.toggle("ac-window-maximized", maximized);
      } catch {
      }
    };
    void syncMaximized();
    const unlisten = win.onResized(() => {
      void syncMaximized();
    });
    return () => {
      disposed = true;
      void unlisten.then((off) => off());
      root.classList.remove("ac-window-rounded", "ac-window-maximized");
    };
  }, []);

  useEffect(() => {
    if (!isDesktopRuntime()) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      void checkForDesktopUpdate()
        .then((update) => {
          if (!cancelled && update) setDesktopUpdate(update);
        })
        .catch((error) => {
          logFrontendError("update-check", error instanceof Error ? error.message : String(error));
        });
    }, 4_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (shellHidden || !isDesktopRuntime()) return undefined;
    let cancelled = false;
    void getVersion()
      .then((version) => {
        if (cancelled || !version) return;
        const entry = findReleaseEntry(version);
        if (!entry) return;
        if (!shouldShowReleaseNotice(readReleaseNoticeSeen(window.localStorage), version)) return;
        setReleaseNotice({ entry, version });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [shellHidden]);
  const dismissReleaseNotice = useCallback(() => {
    if (releaseNotice) writeReleaseNoticeSeen(window.localStorage, releaseNotice.version);
    setReleaseNotice(null);
  }, [releaseNotice]);

  useEffect(() => {
    if (shellHidden) return undefined;
    const controller = new AbortController();
    void getDefaultProviderStatus({ signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setActiveConnectionProfile(result.profile_id);
        setCapability(result.status);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCapability("unavailable");
      });
    return () => controller.abort();
  }, [shellHidden, settingsRoute, member.me?.member]);

  useEffect(() => {
    if (shellHidden) return undefined;
    const controller = new AbortController();
    void listProviderProfiles({ signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        const profiles = Array.isArray(result?.profiles) ? result.profiles : [];
        const active = profiles.find((profile) => profile.is_default) ?? profiles[0] ?? null;
        setProvider(active);
        setHasUserProvider(profiles.some((profile) => profile.provider_id !== OFFICIAL_RELAY_PROVIDER_ID));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [shellHidden, settingsRoute, capability, member.me?.member]);

  useMemberDeepLinks({
    onRefreshed: () => notifyMemberStateChanged(),
  }, !shellHidden);

  useEffect(() => {
    if (shellHidden) return undefined;
    const onExchanged = (event: Event) => {
      if ((event as CustomEvent<{ member?: unknown }>).detail?.member === true) return;
      router.push("/settings?provider=official#llm-provider");
    };
    window.addEventListener(MEMBER_EXCHANGED_EVENT, onExchanged);
    return () => window.removeEventListener(MEMBER_EXCHANGED_EVENT, onExchanged);
  }, [router, shellHidden]);

  const trial = parseTrialState(member.me);
  const trialFlushedRef = useRef(false);
  useEffect(() => {
    setActiveTrialState(parseTrialState(member.me));
    if (trialFlushedRef.current) return;
    trialFlushedRef.current = true;
    void flushPendingTrialEvents();
  }, [member.me]);
  useEffect(() => {
    const reportAnalysisDone = (event: Event) => {
      const ref = (event as CustomEvent<{ analysis_ref?: unknown }>).detail?.analysis_ref;
      if (typeof ref === "string" && ref) void reportTrialEvent("analysis_done", ref);
    };
    const reportQuestionAnswered = (event: Event) => {
      const runRef = (event as CustomEvent<{ run_ref?: unknown }>).detail?.run_ref;
      if (typeof runRef === "string" && runRef) void reportTrialEvent("question_answered", runRef);
    };
    window.addEventListener(ANALYSIS_AUTO_TEACH_EVENT, reportAnalysisDone);
    window.addEventListener(TRIAL_QUESTION_ANSWERED_EVENT, reportQuestionAnswered);
    return () => {
      window.removeEventListener(ANALYSIS_AUTO_TEACH_EVENT, reportAnalysisDone);
      window.removeEventListener(TRIAL_QUESTION_ANSWERED_EVENT, reportQuestionAnswered);
    };
  }, []);

  useEffect(() => {
    if (shellHidden) return;
    const welcomeTrial = parseTrialState(member.me);
    if (welcomeTrial === null || welcomeTrial.analysesRemaining !== 1) return;
    try {
      if (window.localStorage.getItem(TRIAL_WELCOMED_KEY) === "1") return;
      window.localStorage.setItem(TRIAL_WELCOMED_KEY, "1");
    } catch {
      return;
    }
    notifySessionFeedback(t("trial.welcome.toast"));
  }, [member.me, notifySessionFeedback, shellHidden, t]);


  const coachSessionsLoadedRef = useRef(false);
  const userSelectedSessionRef = useRef<{ id: number; prevRoute: number | null } | null>(null);
  useEffect(() => {
    if (shellHidden) return undefined;
    const controller = new AbortController();
    void listCoachSessions({ signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      coachSessionsLoadedRef.current = true;
      setCoachSessions(result.sessions as SessionRailSession[]);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [shellHidden]);

  useEffect(() => {
    if (!coachWorkspaceRoute) return;
    if (new URLSearchParams(window.location.search).get("intent") !== "coach-analysis") return;
    if (selectedCoachSessionId === null && !draftSession) setDraftSession(true);
    window.history.replaceState(null, "", window.location.pathname);
  }, [coachWorkspaceRoute, searchParams, selectedCoachSessionId, draftSession]);

  useEffect(() => {
    if (draftSession) {
      pendingBindSessionIdRef.current = null;
      setHandoverSessionId(null);
      if (selectedCoachSessionId !== null) setSelectedCoachSessionId(null);
      return;
    }
    const pendingBind = pendingBindSessionIdRef.current;
    if (pendingBind !== null) {
      if (
        selectedCoachSessionId === pendingBind
        || (routeSessionId !== null && routeSessionId !== pendingBind)
        || coachSessions.some((session) => Number(session.id) === pendingBind)
      ) {
        pendingBindSessionIdRef.current = null;
        setHandoverSessionId(null);
      } else {
        return;
      }
    }
    if (routeSessionId !== null) {
      const userSelect = userSelectedSessionRef.current;
      if (routeSessionId === selectedCoachSessionId) {
        userSelectedSessionRef.current = null;
      } else if (
        userSelect !== null
        && selectedCoachSessionId === userSelect.id
        && routeSessionId === userSelect.prevRoute
      ) {
        return;
      } else if (userSelect !== null) {
        userSelectedSessionRef.current = null;
      }
      if (coachSessions.some((session) => Number(session.id) === routeSessionId)
        || !coachSessionsLoadedRef.current) {
        setSelectedCoachSessionId(routeSessionId);
        return;
      }
      setSelectedCoachSessionId((current) => (current === routeSessionId ? null : current));
      return;
    }
    if (selectedCoachSessionId !== null && coachSessions.some((session) => Number(session.id) === selectedCoachSessionId)) {
      return;
    }
    if (!hasRestoredLastSessionRef.current && coachSessions.length > 0) {
      hasRestoredLastSessionRef.current = true;
      const lastViewedId = readLastCoachSessionId(window.localStorage);
      if (lastViewedId !== null && coachSessions.some((session) => Number(session.id) === lastViewedId)) {
        setSelectedCoachSessionId(lastViewedId);
        return;
      }
    }
    const primary = coachSessions.find((session) => session.kind === "primary");
    setSelectedCoachSessionId(primary ? Number(primary.id) : coachSessions[0] ? Number(coachSessions[0].id) : null);
  }, [coachSessions, draftSession, routeSessionId, selectedCoachSessionId]);

  useEffect(() => {
    if (selectedCoachSessionId !== null) {
      writeLastCoachSessionId(window.localStorage, selectedCoachSessionId);
    }
  }, [selectedCoachSessionId]);

  useEffect(() => {
    setVideoTarget(null);
  }, [selectedCoachSessionId]);

  useEffect(() => {
    if (settingsRoute) return;
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest('[data-settings-page="true"]')) {
      document.activeElement.blur();
    }
  }, [settingsRoute]);

  useEffect(() => {
    if (settingsRoute || settingsPresence.present || settingsChildrenRef.current === null) return;
    settingsChildrenRef.current = null;
    window.requestAnimationFrame(() => document.getElementById("main-content")?.focus());
  }, [settingsPresence.present, settingsRoute]);

  const titlePendingTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (titlePendingTimerRef.current !== null) window.clearTimeout(titlePendingTimerRef.current);
  }, []);
  const reloadCoachSessions = useCallback(async (nextSelectedId?: number | null) => {
    const result = await listCoachSessions();
    const sessions = result.sessions as SessionRailSession[];
    coachSessionsLoadedRef.current = true;
    setCoachSessions(sessions);
    if (sessions.some((session) => (session as CoachSessionOut).title_pending) && titlePendingTimerRef.current === null) {
      titlePendingTimerRef.current = window.setTimeout(() => {
        titlePendingTimerRef.current = null;
        void reloadCoachSessions();
      }, 5000);
    }
    setSelectedCoachSessionId((current) => {
      if (nextSelectedId !== undefined && nextSelectedId !== null && sessions.some((session) => Number(session.id) === nextSelectedId)) {
        return nextSelectedId;
      }
      if (current !== null && sessions.some((session) => Number(session.id) === current)) return current;
      return null;
    });
  }, []);

  useEffect(() => {
    const handleSessionUpdated = () => {
      void reloadCoachSessions();
    };
    window.addEventListener(COACH_SESSION_UPDATED_EVENT, handleSessionUpdated);
    return () => window.removeEventListener(COACH_SESSION_UPDATED_EVENT, handleSessionUpdated);
  }, [reloadCoachSessions]);

  const introTriggerRef = useRef<ReturnType<typeof triggerIntroSession> | null>(null);
  useEffect(() => {
    if (!coachWorkspaceRoute || !onboardingResolved || !startupRouteResolved) return undefined;
    if (introTriggerRef.current === null) {
      introTriggerRef.current = triggerIntroSession({
        getStatus: (signal) => getIntroSession({ signal }),
        create: (signal) => createIntroSession({ signal }),
        onError: (error) =>
          logFrontendError("intro-session", error instanceof Error ? error.message : String(error)),
      });
    }
    let cancelled = false;
    void introTriggerRef.current.then((result) => {
      if (cancelled || !result?.created || result.sessionId === null) return;
      const sessionId = result.sessionId;
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) return;
      pendingBindSessionIdRef.current = sessionId;
      setHandoverSessionId(sessionId);
      void reloadCoachSessions(sessionId).catch(() => {});
      setDraftSession(false);
      router.push(`/s?sessionId=${sessionId}`);
    });
    return () => {
      cancelled = true;
    };
  }, [coachWorkspaceRoute, onboardingResolved, reloadCoachSessions, router, startupRouteResolved]);

  const activeCoachRunRef = useRef(false);
  const handleCoachActiveRunChange = useCallback((active: boolean) => {
    activeCoachRunRef.current = active;
    setCoachRunActive(active);
  }, []);
  const coachRunActive = useCoachRunActive();

  useEffect(() => {
    const seen = readAutoTaughtAnalyses(window.localStorage);
    const handleAutoTeach = async (event: Event) => {
      const detail = (event as CustomEvent<{ analysis_ref?: unknown }>).detail;
      const analysisRef = detail?.analysis_ref;
      if (typeof analysisRef !== "string") return;
      const analysisMatch = /^analysis:([1-9][0-9]*)$/.exec(analysisRef);
      if (!analysisMatch) return;
      invalidateAnalysisPresentationCache(Number(analysisMatch[1]));
      if (seen.has(analysisRef)) return;
      if (activeCoachRunRef.current) return;
      seen.add(analysisRef);
      markAnalysisAutoTaught(window.localStorage, analysisRef);
      if (capability !== "ready") return;
      try {
        const run = await createCoachAgentRun(
          buildAnalysisAutoTeachContent(analysisRef),
          selectedCoachSessionId == null ? {} : { sessionId: selectedCoachSessionId },
        );
        setSoftStartRun(run);
        setSelectedCoachSessionId((current) => (current === run.session_id ? current : run.session_id));
        window.dispatchEvent(new CustomEvent(COACH_SESSION_UPDATED_EVENT));
      } catch {
      }
    };
    window.addEventListener(ANALYSIS_AUTO_TEACH_EVENT, handleAutoTeach);
    return () => window.removeEventListener(ANALYSIS_AUTO_TEACH_EVENT, handleAutoTeach);
  }, [capability, selectedCoachSessionId]);

  const handleNewCoachSession = () => {
    setDraftSession(true);
    setSelectedCoachSessionId(null);
    router.push("/");
  };

  const ensureSessionInFlightRef = useRef<Promise<number | null> | null>(null);
  const pendingBindSessionIdRef = useRef<number | null>(null);
  const ensureCoachSession = useCallback((): Promise<number | null> => {
    if (ensureSessionInFlightRef.current) return ensureSessionInFlightRef.current;
    if (pendingBindSessionIdRef.current !== null) return Promise.resolve(pendingBindSessionIdRef.current);
    const promise = (async () => {
      try {
        const session = await createCoachSession();
        pendingBindSessionIdRef.current = session.id;
        setHandoverSessionId(session.id);
        void reloadCoachSessions(session.id).catch(() => {});
        setDraftSession(false);
        router.push(`/s?sessionId=${session.id}`);
        return session.id;
      } catch {
        return null;
      } finally {
        ensureSessionInFlightRef.current = null;
      }
    })();
    ensureSessionInFlightRef.current = promise;
    return promise;
  }, [reloadCoachSessions, router]);

  const handleArchiveCoachSession = async (session: SessionRailSession) => {
    const sessionId = Number(session.id);
    if (selectedCoachSessionId === sessionId) setSelectedCoachSessionId(null);
    try {
      await updateCoachSession(sessionId, { status: "archived" });
    } catch {
      notifySessionFeedback(t("appshell.toast.archiveFailed"));
      return;
    }
    try {
      await reloadCoachSessions(selectedCoachSessionId === sessionId ? null : undefined);
    } catch {
      notifySessionFeedback(t("appshell.toast.reloadFailed"));
    }
  };

  const handleDeleteCoachSession = async (session: SessionRailSession) => {
    const sessionId = Number(session.id);
    setCoachSessions((current) => current.filter((item) => Number(item.id) !== sessionId));
    if (selectedCoachSessionId === sessionId) setSelectedCoachSessionId(null);
    try {
      await deleteCoachSession(sessionId);
    } catch {
      notifySessionFeedback(t("appshell.toast.deleteFailed"));
      void reloadCoachSessions().catch(() => {});
      return;
    }
    if (routeSessionId === sessionId) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("sessionId");
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname);
    }
    notifySessionFeedback(t("appshell.toast.deleted"));
    try {
      await reloadCoachSessions(selectedCoachSessionId === sessionId ? null : undefined);
    } catch {
      notifySessionFeedback(t("appshell.toast.reloadFailed"));
    }
  };

  const [coachHomeActive, setCoachHomeActive] = useState(false);

  const chip = memberChipView(
    member.me,
    providerName ? { providerName, connected: capability === "ready", failed: providerFailed } : null,
  );
  const chipEmail = chip.email;

  const trialPaywall = trial !== null
    && trial.analysesRemaining <= 0
    && trial.questionsRemaining <= 0
    && member.me?.member !== true
    && !hasUserProvider;

  const topbarSessionTitle = draftSession
    ? NEW_SESSION_TITLE
    : (coachSessions.find((session) => Number(session.id) === selectedCoachSessionId)?.title ?? NEW_SESSION_TITLE);
  const topbarTitle = topbarSessionTitle === NEW_SESSION_TITLE ? t("appshell.topbar.newSession") : topbarSessionTitle;

  if (shellHidden) return <ErrorBoundary>{children}</ErrorBoundary>;

  return (
    <div className="task3-app">
      <a className="task3-skip-link" href="#main-content">{t("appshell.skipLink")}</a>
      <div className="task3-wincontrols-global">
        <TauriWindowControls />
      </div>
      <div
        className="task3-workspace"
        data-coach-workspace={coachWorkspaceRoute || undefined}
        data-page-workspace={!coachWorkspaceRoute && !settingsRoute || undefined}
        data-settings-route={settingsRoute || undefined}
        data-session-rail={showSessionRail || undefined}
      >
        {keepSessionRailMounted ? (
          <SessionRail
            className={settingsRoute ? "task7-session-rail--route-hidden" : undefined}
            currentSessionId={draftSession ? "draft" : selectedCoachSessionId}
            onArchiveSession={(session) => void handleArchiveCoachSession(session)}
            onHistory={() => router.push("/history")}
            onNewSession={handleNewCoachSession}
            onSelectSession={(session) => {
              if (session.id === "draft") return;
              setDraftSession(false);
              setSelectedCoachSessionId(Number(session.id));
              userSelectedSessionRef.current = { id: Number(session.id), prevRoute: routeSessionId };
              router.push(`/s?sessionId=${session.id}`);
            }}
            onSettings={() => router.push("/settings")}
            onSoftDeleteSession={(session) => void handleDeleteCoachSession(session)}
            account={{
              kind: chip.kind,
              email: chipEmail,
              pct: member.me?.pools.sub?.pct ?? null,
              engine: providerName,
              status: chip.status,
              tone: chip.tone,
              relink: chip.relink,
            }}
            accountSelected={memberCenterRoute}
            onAccountClick={() => router.push("/account")}
            providerStatus={providerFailed ? "unavailable" : capability === "ready" ? "ready" : capability === "loading" ? "loading" : capability === "unavailable" ? "unavailable" : "waiting"}
                    sessions={
                      draftSession
                        ? [{ id: "draft", title: NEW_SESSION_TITLE, kind: "conversation" }, ...coachSessions]
                        : handoverSessionId !== null && !coachSessions.some((session) => Number(session.id) === handoverSessionId)
                          ? [{ id: handoverSessionId, title: NEW_SESSION_TITLE, kind: "conversation" }, ...coachSessions]
                          : coachSessions
                    }
          />
        ) : null}
        <main
          aria-hidden={settingsRoute || undefined}
          className="task3-route-content"
          id={settingsRoute ? undefined : "main-content"}
          tabIndex={-1}
        >
          {startupPending ? (
            <>
              <div aria-hidden="true" className="task3-home-drag-band" onMouseDown={startWindowDraggingOnBackground} />
              <div className="task3-workspace-loading" role="status">
                <img className="task3-runtime-gate__mark" src="/logo-mark.png" alt="" />
                <div className="task3-runtime-gate__track" aria-hidden="true">
                  <div className="task3-runtime-gate__thumb" />
                </div>
                <span className="task3-runtime-gate__status">{t("history.refresh.loading")}</span>
              </div>
            </>
          ) : (
            <>
              <div
                aria-hidden={!coachWorkspaceRoute || undefined}
                className="task3-coach-view"
                data-video-open={Boolean(videoTarget) && !videoClosing || undefined}
                ref={coachViewRef}
                style={{
                  display: coachWorkspaceRoute ? undefined : "none",
                  "--task3-conv-w": conversationWidth != null ? `${conversationWidth}px` : undefined,
                } as CSSProperties}
              >
                <ErrorBoundary>
                    {coachHomeActive ? (
                      /* 首页无顶栏（v6 拍板）保留，但顶部槽位放一条透明拖拽
                         带：首页右侧顶栏也能拖窗口，不再只能拖 logo 区
                         （0911 点点）。左键空白才拖（OnBackground 助手）。 */
                      <div
                        aria-hidden="true"
                        className="task3-home-drag-band"
                        onMouseDown={startWindowDraggingOnBackground}
                      />
                    ) : (
                      <div
                        className="task3-coach-topbar"
                        onMouseDown={(event) => {
                          if (event.button === 0) void startWindowDragging();
                        }}
                      >
                        <CoachConnectionDot capability={capability} failed={providerFailed} />
                        <span className="task3-coach-topbar-title">{topbarTitle}</span>
                        <div className="task3-coach-topbar-slot" id="task3-coach-topbar-slot" />
                      </div>
                    )}
                    <div className="task3-coach-stage">
                      {videoTarget ? <CoachVideoPane analysisRef={videoTarget.analysisRef} coachMessages={coachAssistantTexts} initialTimeMs={videoTarget.timeMs} jumpSeq={videoTarget.seq} onClose={closeVideoPane} /> : null}
                      <div className="task3-coach-conversation">
                  <CoachPanel
                    capability={capability}
                    draftSession={draftSession}
                    handoverSessionId={handoverSessionId}
                    onActiveRunChange={handleCoachActiveRunChange}
                    onCoachMessagesChange={handleCoachMessagesChange}
                    onEnsureSession={ensureCoachSession}
                    onHomeShellChange={setCoachHomeActive}
                    onOpenVideo={openVideoPane}
                    pathname={pathname}
                    sessionId={selectedCoachSessionId}
                    softStartRun={softStartRun}
                    trialPaywall={trialPaywall}
                  />
                </div>
                {videoTarget && !videoClosing ? (
                  <div
                    aria-label={t("appshell.splitHandle.ariaLabel")}
                    aria-orientation="vertical"
                    className="task3-video-split-handle"
                    onPointerDown={startSplitDrag}
                    role="separator"
                  />
                ) : null}
                    </div>
                </ErrorBoundary>
              </div>
              {!coachWorkspaceRoute && !settingsRoute ? (
                <div
                  className="task3-page-view"
                  data-page-motion={pagePresence.state === "open" ? "open" : "opening"}
                >
                  <ErrorBoundary>{children}</ErrorBoundary>
                </div>
              ) : null}
            </>
          )}
        </main>
        {settingsOverlayVisible ? (
          <main
            aria-hidden={!settingsRoute || undefined}
            className="task3-route-content"
            data-settings-motion={settingsRoute
              ? settingsPresence.state === "open" ? "open" : "opening"
              : "closing"}
            data-settings-page="true"
            id={settingsRoute ? "main-content" : undefined}
            tabIndex={-1}
          >
            <ErrorBoundary>{settingsOverlayChildren}</ErrorBoundary>
          </main>
        ) : null}
      </div>
      {!startupPending && desktopUpdate ? (
        <UpdatePrompt blocked={coachRunActive} onDismiss={() => setDesktopUpdate(null)} update={desktopUpdate} />
      ) : null}
      {!startupPending && releaseNotice && !desktopUpdate ? (
        <ReleaseNoticeCard entry={releaseNotice.entry} onDismiss={dismissReleaseNotice} />
      ) : null}
      {sessionFeedback ? (
        <Toast key={sessionFeedback.seq} onClose={() => setSessionFeedback((current) => (current && current.seq === sessionFeedback.seq ? null : current))}>
          {sessionFeedback.text}
        </Toast>
      ) : null}
    </div>
  );
}
