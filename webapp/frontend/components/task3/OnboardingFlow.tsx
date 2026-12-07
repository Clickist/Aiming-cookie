"use client";


import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  authorizeProviderProfile,
  completeOnboarding,
  createProviderProfile,
  discoverCustomProviderModels,
  exchangeMemberTicket,
  fetchMemberStatus,
  getCaptureStatus,
  getDefaultProviderStatus,
  getProviderAuthCapabilities,
  getProviderAuthOperation,
  getProviderCatalog,
  listProviderProfiles,
  pollMemberLogin,
  startMemberLogin,
  submitProviderAuthInput,
  takeProviderAuthResult,
  testProviderProfile,
  updateProviderProfile,
} from "@/lib/api";
import { isDesktopRuntime, openExternalUrl, setDesktopCaptureEnabled } from "@/lib/desktop";
import { useT, type TranslateFn } from "@/lib/i18n";
import { writeOnboardingCompletedFlag } from "@/lib/onboarding-cache";
import { ACCOUNTS_BASE_URL } from "@/lib/infra-urls";
import { MEMBER_COPY, maskEmail, parseMemberDeepLink } from "@/lib/member";
import {
  clearPendingDeepLink,
  describeMemberDeepLinkUrls,
  isTerminalExchangeCode,
  noteMemberDeepLinkEvent,
  peekPendingDeepLink,
  PENDING_FIRST_RETRY_DELAY_MS,
  PENDING_MAX_ATTEMPTS,
  PENDING_RETRY_INTERVAL_MS,
  stagePendingDeepLink,
} from "@/lib/member-deeplink";
import { parseTrialState } from "@/lib/trial";
import { isMemberWizardType, wizardTypeOptions } from "@/lib/provider-wizard";
import { firstAuthMode, isAuthTerminal, isCustomProviderKind, useCustomModelDiscovery } from "@/lib/provider-helpers";
import type {
  CaptureStatusV1,
  CustomProviderKind,
  CustomProviderProtocol,
  MemberMe,
  ProviderAuthMode,
  ProviderAuthOperation,
  ProviderCatalogEntry,
  ProviderProfile,
} from "@/lib/types";
import { Button, Field, FieldControl, Notice } from "@/ui/primitives";
import { startWindowDragging, TauriWindowControls } from "@/components/task3/TauriWindowControls";


function handleExternalClick(event: { preventDefault(): void }, url: string): void {
  void import("@/lib/desktop").then(({ isDesktopRuntime, openExternalUrl }) => {
    if (isDesktopRuntime()) {
      event.preventDefault();
      void openExternalUrl(url);
    }
  });
}

type ConnectionState = "idle" | "loading" | "authorizing" | "testing" | "ready" | "failed";
type OpenMenu = "provider" | "protocol" | "model" | null;

type MemberStage = "waiting" | "not_subscribed" | "member" | "test_failed";

const CUSTOM_PROVIDER_ID = "custom";
const MEMBER_SUBSCRIBE_URL = `${ACCOUNTS_BASE_URL}/pay`;
const MEMBER_POLL_INTERVAL_MS = 3000;
const CUSTOM_PROTOCOLS: Record<CustomProviderKind, { label: string; discovery: CustomProviderProtocol }> = {
  custom_openai_compatible: {
    label: "OpenAI-compatible",
    discovery: "openai-completions",
  },
  custom_anthropic_compatible: {
    label: "Anthropic-compatible",
    discovery: "anthropic-messages",
  },
};

function authModeLabel(t: TranslateFn, mode: ProviderAuthMode): string {
  if (mode === "api_key") return "API Key";
  if (mode === "oauth") return t("onboarding.authMode.oauth");
  return t("onboarding.authMode.env");
}

export function OnboardingFlow() {
  const router = useRouter();
  const t = useT();
  const [step, setStep] = useState<1 | 2>(1);
  const [providers, setProviders] = useState<ProviderCatalogEntry[]>([]);
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [authMode, setAuthMode] = useState<ProviderAuthMode>("api_key");
  const [apiKey, setApiKey] = useState("");
  const [custom, setCustom] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customProtocolNeedsChoice, setCustomProtocolNeedsChoice] = useState(false);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>("loading");
  const [profileId, setProfileId] = useState<number | null>(null);
  const [savedProfile, setSavedProfile] = useState<ProviderProfile | null>(null);
  const [operation, setOperation] = useState<ProviderAuthOperation | null>(null);
  const [promptValue, setPromptValue] = useState("");
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<"success" | "info" | "error">("error");
  const [catalogUnavailable, setCatalogUnavailable] = useState(false);
  const [captureOptIn, setCaptureOptIn] = useState(false);
  const [captureStatus, setCaptureStatus] = useState<CaptureStatusV1 | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [desktop, setDesktop] = useState(false);
  const memberSelected = providerId !== "" && isMemberWizardType(providerId) && !custom;
  const [memberStage, setMemberStage] = useState<MemberStage>("waiting");
  const [memberMe, setMemberMe] = useState<MemberMe | null>(null);
  const [memberMessage, setMemberMessage] = useState("");
  const [memberBusy, setMemberBusy] = useState(false);
  const [memberLoginUrl, setMemberLoginUrl] = useState("");
  const providerMenuRef = useRef<HTMLDivElement>(null);
  const protocolMenuRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);

  const customDiscovery = useCustomModelDiscovery({
    baseUrl: customBaseUrl,
    apiKey,
    enabled: custom && !customProtocolNeedsChoice,
    discover: discoverCustomProviderModels,
  });
  const {
    models: customModels,
    state: customModelState,
    message: customModelMessage,
    error: customModelError,
    protocolConfirmed: customProtocolConfirmed,
    kind: customKind,
  } = customDiscovery;

  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.provider_id === providerId),
    [providerId, providers],
  );

  const memberTrialAvailable = useMemo(() => {
    const trial = parseTrialState(memberMe);
    return trial !== null && trial.analysesRemaining > 0;
  }, [memberMe]);

  useEffect(() => {
    setDesktop(isDesktopRuntime());
  }, []);

  const syncMemberState = useCallback(async (): Promise<MemberMe | null> => {
    const status = await fetchMemberStatus().catch(() => null);
    if (!status || !status.ok || !status.logged_in) {
      setMemberMe(null);
      return null;
    }
    setMemberMe(status.me);
    if (status.me.member) {
      setMemberStage("member");
      return status.me;
    }
    setMemberStage("not_subscribed");
    return status.me;
  }, []);

  const probeMemberConnection = useCallback(async (): Promise<boolean> => {
    try {
      const { testMemberConnection } = await import("@/lib/api");
      const result = await testMemberConnection();
      if (result.ok) {
        setMemberStage("member");
        setMemberMessage("");
        return true;
      }
      setMemberStage("test_failed");
      setMemberMessage(result.message);
      return false;
    } catch {
      setMemberStage("test_failed");
      setMemberMessage(t("onboarding.member.testFailedToStart"));
      return false;
    }
  }, [t]);

  const consumePendingDeepLinkBeforeRestart = useCallback(async (): Promise<boolean> => {
    const entry = peekPendingDeepLink();
    if (!entry) return false;
    const link = parseMemberDeepLink(entry.url);
    if (!link || !link.ticket || !link.dc) {
      clearPendingDeepLink(entry.url);
      return false;
    }
    if (entry.attempts >= PENDING_MAX_ATTEMPTS) {
      noteMemberDeepLinkEvent("pending deep-link retries exhausted; starting a new flow");
      return false;
    }
    setMemberBusy(true);
    try {
      const result = await exchangeMemberTicket({ ticket: link.ticket, dc: link.dc });
      if (result.ok) {
        clearPendingDeepLink(entry.url);
        await syncMemberState();
        return true;
      }
      if (isTerminalExchangeCode(result.code)) {
        noteMemberDeepLinkEvent(`pending deep-link terminally rejected: ${result.code}`);
        clearPendingDeepLink(entry.url);
        return false;
      }
      stagePendingDeepLink(entry.url);
      noteMemberDeepLinkEvent(`pending deep-link exchange failed transiently: ${result.code}`);
      return true;
    } catch (error) {
      stagePendingDeepLink(entry.url);
      noteMemberDeepLinkEvent(
        `pending deep-link deferred (runtime unavailable): ${error instanceof Error ? error.message : String(error)}`,
      );
      return true;
    } finally {
      setMemberBusy(false);
    }
  }, [syncMemberState]);

  const startMemberFlow = useCallback(async (): Promise<void> => {
    setMemberStage("waiting");
    setMemberMessage("");
    if (!isDesktopRuntime()) {
      setMemberMessage(t("onboarding.member.browserPreviewBlocked"));
      return;
    }
    if (await consumePendingDeepLinkBeforeRestart()) return;
    const result = await startMemberLogin();
    if (!result.ok) {
      setMemberMessage(result.message);
      return;
    }
    setMemberLoginUrl(result.login_url);
    try {
      await openExternalUrl(result.login_url);
    } catch {
      setMemberMessage(t("onboarding.member.browserFailed"));
    }
  }, [consumePendingDeepLinkBeforeRestart, t]);

  const reopenMemberBrowser = useCallback(async (): Promise<void> => {
    if (memberLoginUrl) {
      try {
        await openExternalUrl(memberLoginUrl);
        return;
      } catch {
      }
    }
    await startMemberFlow();
  }, [memberLoginUrl, startMemberFlow]);

  useEffect(() => {
    if (!memberSelected) return;
    void startMemberFlow();
  }, [memberSelected, startMemberFlow]);

  const handledUrlsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!memberSelected || !desktop) return undefined;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const process = async (urls: string[] | null) => {
      const fresh = (urls ?? []).filter((url) => !handledUrlsRef.current.has(url));
      if (!fresh.length) return;
      const sourceUrl = fresh.find((url) => parseMemberDeepLink(url) !== null);
      if (!sourceUrl) {
        for (const url of fresh) handledUrlsRef.current.add(url);
        return;
      }
      const link = parseMemberDeepLink(sourceUrl);
      if (!link) return;
      if (link.scene === "open" || !link.ticket || !link.dc) {
        await syncMemberState();
        for (const url of fresh) handledUrlsRef.current.add(url);
        return;
      }
      setMemberBusy(true);
      try {
        const result = await exchangeMemberTicket({ ticket: link.ticket, dc: link.dc });
        if (disposed) return;
        if (!result.ok) {
          if (isTerminalExchangeCode(result.code)) {
            for (const url of fresh) handledUrlsRef.current.add(url);
          } else {
            stagePendingDeepLink(sourceUrl);
            noteMemberDeepLinkEvent(`onboarding exchange failed transiently: ${result.code}`);
          }
          await syncMemberState();
          return;
        }
        for (const url of fresh) handledUrlsRef.current.add(url);
        clearPendingDeepLink(sourceUrl);
        if (result.connection_ok === false) {
          const me = await syncMemberState();
          if (me?.member) {
            setMemberStage("test_failed");
            setMemberMessage(result.connection_message ?? t("onboarding.member.testFailedFallback"));
          }
          return;
        }
        const me = await syncMemberState();
        if (me?.member) setMemberStage("member");
      } catch (error) {
        stagePendingDeepLink(sourceUrl);
        noteMemberDeepLinkEvent(
          `onboarding exchange deferred: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (!disposed) setMemberBusy(false);
      }
    };

    const retryPending = () => {
      if (disposed) return;
      const entry = peekPendingDeepLink();
      if (!entry || handledUrlsRef.current.has(entry.url)) return;
      void process([entry.url]);
    };
    const firstRetry = window.setTimeout(retryPending, PENDING_FIRST_RETRY_DELAY_MS);
    const retryTimer = window.setInterval(retryPending, PENDING_RETRY_INTERVAL_MS);

    void (async () => {
      try {
        const { getCurrent, onOpenUrl } = await import("@tauri-apps/plugin-deep-link");
        if (disposed) return;
        unlisten = await onOpenUrl((urls) => {
          noteMemberDeepLinkEvent(describeMemberDeepLinkUrls(urls, "event"));
          void process(urls);
        });
        if (disposed) {
          unlisten();
          unlisten = null;
          return;
        }
        const current = await getCurrent();
        if (current && current.length) {
          noteMemberDeepLinkEvent(describeMemberDeepLinkUrls(current, "cold-start"));
        }
        await process(current);
      } catch {
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
      window.clearTimeout(firstRetry);
      window.clearInterval(retryTimer);
    };
  }, [memberSelected, desktop, syncMemberState]);

  useEffect(() => {
    if (!memberSelected || !desktop) return;
    void (async () => {
      const me = await syncMemberState();
      if (me?.member) await probeMemberConnection();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberSelected, desktop]);

  useEffect(() => {
    if (!memberSelected || !desktop) return undefined;
    const keepPolling = memberStage === "waiting"
      || (memberStage === "not_subscribed" && !memberTrialAvailable);
    if (!keepPolling) return undefined;
    const timer = window.setInterval(() => {
      void syncMemberState();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [memberSelected, desktop, memberStage, memberTrialAvailable, syncMemberState]);

  const pollLoginInflightRef = useRef(false);
  useEffect(() => {
    if (!memberSelected || !desktop || memberStage !== "waiting") return undefined;
    let disposed = false;
    const timer = window.setInterval(async () => {
      if (disposed || pollLoginInflightRef.current) return;
      pollLoginInflightRef.current = true;
      try {
        const result = await pollMemberLogin();
        if (disposed) return;
        if (result.outcome === "pending" || result.outcome === "error") return;
        if (result.outcome === "stopped") {
          if (result.code !== "no_pending") setMemberMessage(result.message);
          return;
        }
        if (result.connection_ok === false) {
          const me = await syncMemberState();
          if (!disposed && me?.member) {
            setMemberStage("test_failed");
            setMemberMessage(result.connection_message ?? t("onboarding.member.testFailedFallback"));
          }
          return;
        }
        const me = await syncMemberState();
        if (!disposed && me?.member) setMemberStage("member");
      } catch {
      } finally {
        pollLoginInflightRef.current = false;
      }
    }, MEMBER_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [memberSelected, desktop, memberStage, syncMemberState, t]);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.allSettled([
      getProviderCatalog({ signal: controller.signal }),
      getProviderAuthCapabilities({ signal: controller.signal }),
      getDefaultProviderStatus({ signal: controller.signal }),
      listProviderProfiles({ signal: controller.signal }),
    ]).then(([catalogResult, capabilityResult, statusResult, profilesResult]) => {
      if (controller.signal.aborted) return;
      if (catalogResult.status === "fulfilled") {
        setCatalogUnavailable(false);
        const catalogProviders = catalogResult.value.providers;
        if (capabilityResult.status === "fulfilled") {
          const modes = new Map(capabilityResult.value.providers.map((item) => [item.provider_id, item.auth_modes]));
          setProviders(catalogProviders.map((provider) => ({
            ...provider,
            auth_modes: modes.get(provider.provider_id) ?? provider.auth_modes,
          })));
        } else {
          setProviders(catalogProviders);
        }
      } else {
        setCatalogUnavailable(true);
        setMessage(t("onboarding.catalog.unavailable"));
        setMessageTone("error");
      }
      if (statusResult.status === "fulfilled" && statusResult.value.status === "ready") {
        setProfileId(statusResult.value.profile_id);
        setConnectionState("ready");
        setCatalogUnavailable(false);
        setMessage(t("onboarding.connect.successSaved"));
        setMessageTone("success");
        if (profilesResult.status === "fulfilled") {
          const profile = profilesResult.value.profiles.find((item) => item.id === statusResult.value.profile_id) ?? null;
          setSavedProfile(profile);
          if (profile && isCustomProviderKind(profile.kind)) {
            setCustom(true);
            customDiscovery.confirmProtocol(profile.kind);
            setCustomBaseUrl(profile.base_url ?? "");
            setCustomModel(profile.model_id);
          } else if (profile) {
            setProviderId(profile.provider_id);
            setModelId(profile.model_id);
          }
        }
      } else {
        setConnectionState("idle");
      }
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!selectedProvider) return;
    setAuthMode(firstAuthMode(selectedProvider.auth_modes));
  }, [selectedProvider]);

  useEffect(() => {
    if (customDiscovery.needsProtocolChoice && !customProtocolNeedsChoice) {
      setCustomProtocolNeedsChoice(true);
    }
  }, [customDiscovery.needsProtocolChoice, customProtocolNeedsChoice]);

  useEffect(() => {
    const closeMenus = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        providerMenuRef.current?.contains(target)
        || protocolMenuRef.current?.contains(target)
        || modelMenuRef.current?.contains(target)
      ) return;
      setOpenMenu(null);
    };
    document.addEventListener("mousedown", closeMenus);
    return () => document.removeEventListener("mousedown", closeMenus);
  }, []);

  useEffect(() => {
    if (!operation || isAuthTerminal(operation)) return;
    const timer = window.setTimeout(() => {
      void getProviderAuthOperation(operation.id)
        .then(async (next) => {
          setOperation(next);
          if (next.status === "succeeded" && profileId !== null) {
            setConnectionState("testing");
            await takeProviderAuthResult(profileId, next.id);
            const status = await testProviderProfile(profileId);
            setConnectionState(status.status === "ready" ? "ready" : "failed");
            setMessage(status.status === "ready" ? t("onboarding.connect.successModel", { model: custom ? customModel : selectedModelLabel }) : status.message);
            setMessageTone(status.status === "ready" ? "success" : "error");
            if (status.status === "ready") refreshCatalogModels();
          } else if (["failed", "cancelled", "timed_out"].includes(next.status)) {
            setConnectionState("failed");
            setMessage(t("onboarding.auth.incomplete"));
            setMessageTone("error");
          }
        })
        .catch(() => {
          setConnectionState("failed");
          setMessage(t("onboarding.auth.statusUnreadable"));
          setMessageTone("error");
        });
    }, 900);
    return () => window.clearTimeout(timer);
  }, [operation, profileId]);

  useEffect(() => {
    if (step !== 2 || !desktop) return;
    void getCaptureStatus()
      .then(setCaptureStatus)
      .catch(() => setCaptureStatus(null));
  }, [desktop, step]);

  const refreshCatalogModels = () => {
    void getProviderCatalog()
      .then((next) => {
        setProviders((current) => current.map((provider) => {
          const fresh = next.providers.find((item) => item.provider_id === provider.provider_id);
          return fresh ? { ...provider, models: fresh.models } : provider;
        }));
      })
      .catch(() => undefined);
  };

  const connect = async () => {
    setConnectionState("testing");
    setMessage("");
    setOperation(null);
    try {
      const profileInput = custom
        ? {
            name: t("settings.provider.wizard.customProviderName"),
            kind: customKind,
            base_url: customBaseUrl,
            model_id: customModel,
            context_window: selectedCustomModel?.context_window ?? null,
            max_tokens: selectedCustomModel?.max_tokens ?? null,
            api_key: apiKey,
            is_default: true,
          } as const
        : {
            name: selectedProvider?.provider_name ?? providerId,
            kind: "builtin",
            provider_id: providerId,
            model_id: modelId,
            api_key: authMode === "api_key" ? apiKey : undefined,
            is_default: true,
          } as const;
      const profile = profileId === null
        ? await createProviderProfile(profileInput)
        : await updateProviderProfile(profileId, profileInput);
      setProfileId(profile.id);
      if (!custom && authMode === "oauth") {
        setConnectionState("authorizing");
        const next = await authorizeProviderProfile(profile.id, "oauth");
        setOperation(next);
        setMessage(t("onboarding.auth.followProvider"));
        setMessageTone("info");
        return;
      }
      const status = await testProviderProfile(profile.id);
      setConnectionState(status.status === "ready" ? "ready" : "failed");
      setMessage(status.status === "ready" ? t("onboarding.connect.successModel", { model: custom ? customModel : selectedModelLabel }) : status.message);
      setMessageTone(status.status === "ready" ? "success" : "error");
      if (status.status === "ready" && !custom) refreshCatalogModels();
    } catch {
      setConnectionState("failed");
      setMessage(t("onboarding.connect.failed"));
      setMessageTone("error");
    }
  };

  const submitPrompt = async () => {
    const prompt = operation?.prompts[0];
    if (!operation || !prompt || !promptValue) return;
    try {
      const next = await submitProviderAuthInput(operation.id, prompt.prompt_id, promptValue);
      setPromptValue("");
      setOperation(next);
    } catch {
      setMessage(t("onboarding.auth.inputRejected"));
      setMessageTone("error");
    }
  };

  const finish = async () => {
    setFinishing(true);
    setMessage("");
    try {
      if (!desktop || !captureOptIn) throw new Error("capture_required");
      const coordinator = await setDesktopCaptureEnabled(true);
      const status = await getCaptureStatus();
      if (
        !coordinator.enabled
        || status.availability !== "available"
        || !status.platform_supported
        || status.raw_input_permission === "denied"
        || !status.capture_enabled
        || status.runtime_health === "unavailable"
      ) throw new Error("capture_not_ready");
      const state = await completeOnboarding("connected");
      if (state.availability !== "available" || state.onboarding_completed !== true) throw new Error("unavailable");
      writeOnboardingCompletedFlag(true);
      router.push("/");
    } catch {
      setMessage(t("onboarding.capture.saveFailed"));
      setMessageTone("error");
      setFinishing(false);
    }
  };

  const selectedModel = selectedProvider?.models.find((model) => model.model_id === modelId);
  const selectedCustomModel = customModels.find((model) => model.model_id === customModel);
  const selectedModelLabel = selectedModel?.model_name ?? selectedModel?.model_id ?? modelId;
  const connectionReady = connectionState === "ready";
  const memberReady = memberSelected
    && (memberStage === "member" || (memberStage === "not_subscribed" && memberTrialAvailable))
    && connectionState !== "failed";
  const builtinModelSelectable = Boolean(
    selectedProvider
    && (authMode !== "api_key" || apiKey.trim() || (connectionReady && savedProfile?.has_api_key)),
  );
  const menuOpen = openMenu !== null;
  const formComplete = custom
    ? Boolean(customBaseUrl && customModel && apiKey && customProtocolConfirmed)
    : Boolean(providerId && modelId && (authMode !== "api_key" || apiKey));
  const testDisabled = connectionState === "testing"
    || connectionState === "authorizing"
    || (custom && customModelState === "loading")
    || (catalogUnavailable && !custom)
    || menuOpen
    || !formComplete;
  const statusMessage = connectionState === "testing"
    ? t("onboarding.status.testing")
    : connectionState === "authorizing"
      ? t("onboarding.status.authorizing")
      : message;
  const statusTone = connectionState === "testing" || connectionState === "authorizing"
    ? "loading"
    : connectionState === "failed" || (catalogUnavailable && !custom)
      ? "error"
      : connectionReady
        ? "success"
        : null;

  const selectProvider = (nextProviderId: string) => {
    setOpenMenu(null);
    setModelId("");
    setApiKey("");
    setProfileId(null);
    setSavedProfile(null);
    setMessage("");
    setConnectionState("idle");
    if (nextProviderId === CUSTOM_PROVIDER_ID) {
      setCustom(true);
      setProviderId("");
      setAuthMode("api_key");
      setCustomModel("");
      setCustomProtocolNeedsChoice(false);
      customDiscovery.reset();
      return;
    }
    const nextProvider = providers.find((provider) => provider.provider_id === nextProviderId);
    setCustom(false);
    setProviderId(nextProviderId);
    setAuthMode(firstAuthMode(nextProvider?.auth_modes));
  };

  const selectModel = (nextModelId: string) => {
    setModelId(nextModelId);
    setCustomModel(nextModelId);
    setOpenMenu(null);
    setMessage("");
    setConnectionState("idle");
  };

  const updateCustomConnection = (field: "baseUrl" | "apiKey", value: string) => {
    if (field === "baseUrl") setCustomBaseUrl(value);
    else setApiKey(value);
    setCustomModel("");
    setCustomProtocolNeedsChoice(false);
    customDiscovery.reset();
  };

  const selectCustomProtocol = (nextKind: CustomProviderKind) => {
    customDiscovery.confirmProtocol(nextKind);
    setOpenMenu(null);
  };

  const useManualCustomModel = () => {
    setOpenMenu(null);
    setCustomModel("");
    customDiscovery.enterManualMode();
  };

  const wizardTypeLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of wizardTypeOptions({ schema_version: "coach_provider_catalog.v1", providers })) {
      map.set(option.id, option.label);
    }
    return map;
  }, [providers]);

  return (
    <main className="task3-onboarding" id="main-content">
      <div
        className="task3-onboarding-brand"
        onMouseDown={(event) => {
          if (event.button === 0) void startWindowDragging();
        }}
      >
        <span>Aiming Cookie</span>
        <div className="task3-toolbar-spacer" />
        <TauriWindowControls />
      </div>
      <div className="task3-onboarding-progress" aria-label={t("onboarding.progress.ariaLabel", { step })}>
        <span data-active={step === 1 || undefined}>1</span>
        <i />
        <span data-active={step === 2 || undefined}>2</span>
      </div>

      {step === 1 && memberSelected ? (
        <MemberConnect
          busy={memberBusy}
          email={memberMe?.user.email ?? null}
          message={memberMessage}
          onContinue={() => setStep(2)}
          onReopen={() => void reopenMemberBrowser()}
          onRetry={() => void (async () => {
            setMemberBusy(true);
            const me = await syncMemberState();
            if (me?.member) await probeMemberConnection();
            setMemberBusy(false);
          })()}
          onSubscribe={() => void openExternalUrl(MEMBER_SUBSCRIBE_URL)}
          onUseByok={() => selectProvider(CUSTOM_PROVIDER_ID)}
          stage={memberStage}
          trialAvailable={memberTrialAvailable}
        />
      ) : step === 1 ? (
        <section className="task3-onboarding-sheet task3-onboarding-step" aria-labelledby="provider-title" key="provider">
          <h1 id="provider-title">{t("onboarding.title")}</h1>

          <div className="task3-onboarding-wizard-fields">
              <Field label="Provider">
                <div className="task3-onboarding-dropdown" ref={providerMenuRef}>
                  <button
                    aria-controls="onboarding-provider-listbox"
                    aria-expanded={openMenu === "provider"}
                    aria-haspopup="listbox"
                    className="task3-onboarding-dropdown-trigger"
                    disabled={connectionReady}
                    onClick={() => setOpenMenu((current) => current === "provider" ? null : "provider")}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        setOpenMenu("provider");
                      }
                      if (event.key === "Escape") setOpenMenu(null);
                    }}
                    type="button"
                  >
                    <span aria-live="polite">{custom ? t("settings.provider.wizard.customProviderName") : (wizardTypeLabels.get(providerId) ?? selectedProvider?.provider_name ?? t("onboarding.provider.select"))}</span>
                  </button>
                  {openMenu === "provider" ? (
                    <div aria-label={t("onboarding.provider.optionsAria")} className="task3-onboarding-dropdown-menu" id="onboarding-provider-listbox" role="listbox">
                      {providers.some((provider) => isMemberWizardType(provider.provider_id)) ? (
                        <button
                          aria-selected={!custom && isMemberWizardType(providerId)}
                          className="task3-onboarding-dropdown-option"
                          data-member="true"
                          onClick={() => selectProvider("aiming-cookie-relay")}
                          role="option"
                          type="button"
                        >
                          <span>{MEMBER_COPY.providerDropdownLabel}</span>
                          <small>{MEMBER_COPY.providerDropdownHint}</small>
                        </button>
                      ) : null}
                      {providers
                        .filter((provider) => !isMemberWizardType(provider.provider_id))
                        .map((provider) => (
                        <button
                          aria-selected={!custom && provider.provider_id === providerId}
                          className="task3-onboarding-dropdown-option"
                          key={provider.provider_id}
                          onClick={() => selectProvider(provider.provider_id)}
                          role="option"
                          type="button"
                        >
                          <span>{provider.provider_name}</span>
                          <small>{provider.auth_modes.map((mode) => authModeLabel(t, mode)).join(" / ")}</small>
                        </button>
                      ))}
                      <button
                        aria-selected={custom}
                        className="task3-onboarding-dropdown-option"
                        onClick={() => selectProvider(CUSTOM_PROVIDER_ID)}
                        role="option"
                        type="button"
                      >
                        <span>{t("settings.provider.wizard.customProviderName")}</span>
                        <small>{t("onboarding.provider.customHint")}</small>
                      </button>
                    </div>
                  ) : null}
                </div>
              </Field>

              {custom ? (
                <div className="task3-onboarding-custom-fields">
                  <Field label="Base URL">
                    <FieldControl autoComplete="url" disabled={connectionReady} onChange={(event) => updateCustomConnection("baseUrl", event.target.value)} placeholder={customKind === "custom_anthropic_compatible" ? "https://provider.example" : "https://provider.example/v1"} value={customBaseUrl} />
                  </Field>
                  <Field label="API key">
                    <FieldControl
                      autoComplete="off"
                      disabled={connectionReady}
                      onChange={(event) => updateCustomConnection("apiKey", event.target.value)}
                      type="password"
                      value={apiKey}
                    />
                  </Field>
                  {customProtocolNeedsChoice ? <Field label={t("onboarding.protocol.label")}>
                    <div className="task3-onboarding-dropdown" ref={protocolMenuRef}>
                      <button
                        aria-controls="onboarding-protocol-listbox"
                        aria-expanded={openMenu === "protocol"}
                        aria-haspopup="listbox"
                        className="task3-onboarding-dropdown-trigger"
                        disabled={connectionReady}
                        onClick={() => setOpenMenu((current) => current === "protocol" ? null : "protocol")}
                        onKeyDown={(event) => {
                          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                            event.preventDefault();
                            setOpenMenu("protocol");
                          }
                          if (event.key === "Escape") setOpenMenu(null);
                        }}
                        type="button"
                      >
                        <span aria-live="polite">{CUSTOM_PROTOCOLS[customKind].label}</span>
                      </button>
                      {openMenu === "protocol" ? (
                        <div aria-label={t("onboarding.protocol.optionsAria")} className="task3-onboarding-dropdown-menu" id="onboarding-protocol-listbox" role="listbox">
                          {(Object.entries(CUSTOM_PROTOCOLS) as Array<[CustomProviderKind, typeof CUSTOM_PROTOCOLS[CustomProviderKind]]>).map(([kind, protocol]) => (
                            <button
                              aria-selected={kind === customKind}
                              className="task3-onboarding-dropdown-option"
                              key={kind}
                              onClick={() => selectCustomProtocol(kind)}
                              role="option"
                              type="button"
                            >
                              <span>{protocol.label}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </Field> : null}
                  {customModelState === "loading" || customModelMessage ? (
                    <div className="task3-custom-model-discovery" aria-live="polite">
                      {customModelState === "loading" ? <p data-tone="loading">{t("onboarding.model.loading")}</p> : null}
                      {customModelMessage ? <p data-tone={customModelError ? "error" : undefined}>{customModelMessage}</p> : null}
                    </div>
                  ) : null}
                  {customModelState === "loaded" ? (
                    <Field label="Model">
                      <div className="task3-onboarding-dropdown" ref={modelMenuRef}>
                        <button
                          aria-controls="onboarding-model-listbox"
                          aria-expanded={openMenu === "model"}
                          aria-haspopup="listbox"
                          className="task3-onboarding-dropdown-trigger"
                          disabled={connectionReady}
                          onClick={() => setOpenMenu((current) => current === "model" ? null : "model")}
                          onKeyDown={(event) => {
                            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                              event.preventDefault();
                              setOpenMenu("model");
                            }
                            if (event.key === "Escape") setOpenMenu(null);
                          }}
                          type="button"
                        >
                          <span aria-live="polite">{customModel || t("onboarding.model.select")}</span>
                        </button>
                        {openMenu === "model" ? (
                          <div aria-label={t("onboarding.model.optionsAria")} className="task3-onboarding-dropdown-menu" id="onboarding-model-listbox" role="listbox">
                            <div className="task3-onboarding-dropdown-group" role="group" aria-label={t("onboarding.model.available")}>
                              <div className="task3-onboarding-dropdown-label">{t("onboarding.model.available")}</div>
                              {customModels.map((candidate) => (
                                <button
                                  aria-selected={candidate.model_id === customModel}
                                  className="task3-onboarding-dropdown-option"
                                  key={candidate.model_id}
                                  onClick={() => selectModel(candidate.model_id)}
                                  role="option"
                                  type="button"
                                >
                                  <span>{candidate.model_id}</span>
                                </button>
                              ))}
                            </div>
                            <div className="task3-onboarding-dropdown-group">
                              <button className="task3-onboarding-dropdown-option" onClick={useManualCustomModel} type="button">
                                <span>{t("onboarding.model.notListed")}</span>
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </Field>
                  ) : null}
                  {customModelState === "manual" ? (
                    <Field label="Model ID">
                      <FieldControl autoComplete="off" disabled={connectionReady} onChange={(event) => setCustomModel(event.target.value)} value={customModel} />
                    </Field>
                  ) : null}
                </div>
              ) : null}

              {!custom && selectedProvider && selectedProvider.auth_modes.length > 1 ? (
                <div className="task3-auth-modes" role="radiogroup" aria-label={t("onboarding.authMode.ariaLabel")}>
                  {selectedProvider.auth_modes.map((mode) => (
                    <label key={mode}>
                      <input checked={authMode === mode} disabled={connectionReady} name="auth-mode" onChange={() => setAuthMode(mode)} type="radio" />
                      <span>{authModeLabel(t, mode)}</span>
                    </label>
                  ))}
                </div>
              ) : null}

              {!custom && authMode === "api_key" ? (
                <Field label="API key">
                  <FieldControl
                    autoComplete="off"
                    disabled={connectionReady}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder={connectionReady && savedProfile?.has_api_key ? t("onboarding.apikey.savedPlaceholder") : undefined}
                    type="password"
                    value={apiKey}
                  />
                </Field>
              ) : null}

              {!custom && builtinModelSelectable ? (
                <Field label="Model">
                  <div className="task3-onboarding-dropdown" ref={modelMenuRef}>
                    <button
                      aria-controls="onboarding-model-listbox"
                      aria-expanded={openMenu === "model"}
                      aria-haspopup="listbox"
                      className="task3-onboarding-dropdown-trigger"
                      disabled={connectionReady}
                      onClick={() => setOpenMenu((current) => current === "model" ? null : "model")}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                          event.preventDefault();
                          setOpenMenu("model");
                        }
                        if (event.key === "Escape") setOpenMenu(null);
                      }}
                      type="button"
                    >
                      <span aria-live="polite">{selectedModelLabel || t("onboarding.model.select")}</span>
                    </button>
                    {openMenu === "model" && selectedProvider ? (
                      <div aria-label={t("onboarding.model.optionsAria")} className="task3-onboarding-dropdown-menu" id="onboarding-model-listbox" role="listbox">
                        <div className="task3-onboarding-dropdown-group" role="group" aria-label={selectedProvider.provider_name}>
                          <div className="task3-onboarding-dropdown-label">{selectedProvider.provider_name}</div>
                          {selectedProvider.models.map((model) => (
                            <button
                              aria-selected={model.model_id === modelId}
                              className="task3-onboarding-dropdown-option"
                              key={model.model_id}
                              onClick={() => selectModel(model.model_id)}
                              role="option"
                              type="button"
                            >
                              <span>{model.model_name ?? model.model_id}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </Field>
              ) : null}
            </div>

          {operation ? (
            <div className="task3-auth-operation" aria-live="polite">
              {operation.events.map((event, index) => (
                <div key={`${event.type}-${index}`}>
                  {event.type === "auth_url" ? <a href={event.url} rel="noreferrer" target="_blank" onClick={(e) => handleExternalClick(e, event.url)}>{t("onboarding.auth.openProviderPage")}</a> : null}
                  {event.type === "device_code" ? <p>{t("onboarding.auth.deviceCodeLabel")}<strong>{event.user_code}</strong> · <a href={event.verification_uri} rel="noreferrer" target="_blank" onClick={(e) => handleExternalClick(e, event.verification_uri)}>{t("onboarding.auth.verifyLink")}</a></p> : null}
                  {event.type === "progress" ? <p>{event.message}</p> : null}
                </div>
              ))}
              {operation.prompts[0] ? (
                <Field label={operation.prompts[0].message}>
                  <div className="task3-inline-field">
                    <FieldControl autoComplete="off" onChange={(event) => setPromptValue(event.target.value)} type={operation.prompts[0].type === "secret" ? "password" : "text"} value={promptValue} />
                    <Button onClick={() => void submitPrompt()} variant="secondary">{t("onboarding.auth.submit")}</Button>
                  </div>
                </Field>
              ) : null}
            </div>
          ) : null}

          <div className="task3-onboarding-wizard-actions">
            <div />
            <div aria-atomic="true" aria-live="polite" className="task3-onboarding-status">
              {statusMessage && statusTone ? <span data-tone={statusTone}>{statusMessage}</span> : null}
            </div>
            {connectionReady ? (
              <Button className="task3-onboarding-primary" onClick={() => setStep(2)}>{t("onboarding.actions.continue")}</Button>
            ) : (
              <Button className="task3-onboarding-primary" disabled={testDisabled} onClick={() => void connect()}>
                {t("onboarding.connect.test")}
              </Button>
            )}
          </div>
        </section>
      ) : (
        <section className="task3-onboarding-sheet task3-onboarding-step" aria-labelledby="capture-title" key="capture">
          <div className="task3-eyebrow">{t("onboarding.capture.eyebrow")}</div>
          <h1 id="capture-title">{t("onboarding.capture.title")}</h1>
          <p className="task3-lead">{t("onboarding.capture.lead")}</p>
          {desktop ? (
            <label className="task3-opt-in-row">
              <input checked={captureOptIn} onChange={(event) => setCaptureOptIn(event.target.checked)} type="checkbox" />
              <span><strong>{t("onboarding.capture.optInLabel")}</strong><small>{t("onboarding.capture.optInNote")}</small></span>
            </label>
          ) : (
            <Notice title={t("onboarding.capture.browserTitle")}>{t("onboarding.capture.browserBody")}</Notice>
          )}
          {captureStatus?.availability === "available" ? (
            <div className="task3-capture-facts">
              <span>{t("onboarding.capture.platformSupported")} <strong>{captureStatus.platform_supported ? t("onboarding.capture.yes") : t("onboarding.capture.no")}</strong></span>
              <span>{t("onboarding.capture.rawInputPermission")} <strong>{captureStatus.raw_input_permission === "granted" ? t("onboarding.capture.permissionGranted") : captureStatus.raw_input_permission === "denied" ? t("onboarding.capture.permissionDenied") : t("onboarding.capture.permissionPending")}</strong></span>
              <span>{t("onboarding.capture.currentCapture")} <strong>{captureStatus.capture_enabled ? t("onboarding.capture.captureEnabled") : t("onboarding.capture.captureDisabled")}</strong></span>
            </div>
          ) : null}
          {message ? <Notice tone={messageTone}>{message}</Notice> : null}
          <div className="task3-onboarding-actions">
            <Button onClick={() => setStep(1)} variant="secondary">{t("onboarding.capture.back")}</Button>
            <Button disabled={finishing || !desktop || !captureOptIn || !(connectionReady || memberReady)} onClick={() => void finish()}>{finishing ? t("onboarding.capture.saving") : t("onboarding.capture.enter")}</Button>
          </div>
        </section>
      )}
    </main>
  );
}

function MemberConnect({
  stage,
  email,
  busy,
  message,
  onContinue,
  onReopen,
  onRetry,
  onSubscribe,
  onUseByok,
  trialAvailable,
}: {
  stage: MemberStage;
  email: string | null;
  busy: boolean;
  message: string;
  onContinue: () => void;
  onReopen: () => void;
  onRetry: () => void;
  onSubscribe: () => void;
  onUseByok: () => void;
  trialAvailable: boolean;
}) {
  const t = useT();
  return (
    <section className="task3-onboarding-sheet task3-onboarding-step task3-member-connect" aria-labelledby="member-title" key="member">
      <h1 id="member-title">{t("onboarding.member.title")}</h1>

      {stage === "waiting" ? (
        <>
          <div className="task3-member-card" data-tone="waiting">
            <div aria-hidden="true" className="task3-member-glyph">🌐</div>
            <strong>{MEMBER_COPY.waitingTitle}</strong>
            <p>
              {MEMBER_COPY.waitingBody}
              <br />
              {MEMBER_COPY.waitingReopenHint}
              <button className="task3-member-link" onClick={onReopen} type="button">{t("onboarding.member.reopenLink")}</button>
            </p>
          </div>
          <Button disabled={busy} onClick={onReopen} variant="secondary">{MEMBER_COPY.reopenBrowser}</Button>
        </>
      ) : null}

      {stage === "not_subscribed" ? (
        <>
          <div className="task3-member-card" data-tone="account">
            <div aria-hidden="true" className="task3-member-glyph">👤</div>
            <strong>
              {MEMBER_COPY.notSubscribedPrefix}
              {email ? ` ${maskEmail(email)}` : ""} · {MEMBER_COPY.notSubscribedSuffix}
            </strong>
            <p>
              {MEMBER_COPY.notSubscribedBody}
              {!trialAvailable ? (
                <>
                  <br />
                  {MEMBER_COPY.notSubscribedBodyLine2}
                </>
              ) : null}
            </p>
            {trialAvailable ? (
              <p className="task3-member-hint">{t("onboarding.member.trialHint")}</p>
            ) : null}
          </div>
          {trialAvailable ? (
            <>
              <Button className="task3-member-primary" onClick={onContinue} variant="primary">{t("onboarding.member.trialCta")}</Button>
              <button className="task3-member-link" style={{ textDecoration: "underline" }} onClick={onReopen} disabled={busy}>{MEMBER_COPY.reopenBrowser}</button>
            </>
          ) : (
            <>
              <Button className="task3-member-primary" onClick={onSubscribe} variant="primary">{MEMBER_COPY.openSubscribePage}</Button>
              <div className="task3-member-secondary-actions">
                <Button disabled={busy} onClick={onReopen} variant="secondary">{MEMBER_COPY.reopenBrowser}</Button>
              </div>
            </>
          )}
          <Button onClick={onUseByok} variant="ghost">{MEMBER_COPY.useByok}</Button>
        </>
      ) : null}

      {stage === "member" ? (
        <>
          <div className="task3-member-card" data-tone="member">
            <div aria-hidden="true" className="task3-member-glyph">✅</div>
            <strong>{MEMBER_COPY.alreadyMember}</strong>
            <p>
              {MEMBER_COPY.alreadyMemberBody}
              <br />
              {MEMBER_COPY.alreadyMemberBodyLine2}
            </p>
          </div>
          <p className="task3-member-ok">● {MEMBER_COPY.connected}</p>
          <Button className="task3-member-primary" onClick={onContinue} variant="primary">{MEMBER_COPY.continueLabel}</Button>
        </>
      ) : null}

      {stage === "test_failed" ? (
        <>
          <div className="task3-member-card" data-tone="error">
            <div aria-hidden="true" className="task3-member-glyph">⚠️</div>
            <strong data-tone="error">{MEMBER_COPY.testFailed}</strong>
            <p>
              {message || MEMBER_COPY.testFailedBody}
              <br />
              {MEMBER_COPY.testFailedBodyLine2}
            </p>
          </div>
          <Button className="task3-member-primary" disabled={busy} onClick={onRetry} variant="primary">{MEMBER_COPY.retryConnect}</Button>
          <Button disabled={busy} onClick={onReopen} variant="secondary">{MEMBER_COPY.reopenBrowser}</Button>
          <Button onClick={onUseByok} variant="ghost">{MEMBER_COPY.useByok}</Button>
        </>
      ) : null}

      {stage === "waiting" ? <Button onClick={onUseByok} variant="ghost">{MEMBER_COPY.useByok}</Button> : null}
      {message && stage === "waiting" ? <Notice tone="warning">{message}</Notice> : null}
    </section>
  );
}
