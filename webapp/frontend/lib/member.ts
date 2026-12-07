
import { t } from "./i18n/core";
import type { MemberMe, MemberPool } from "./types";

export const MEMBER_DEEP_LINK_SCHEME = "aimingcookie";
export const MEMBER_DEEP_LINK_HOST = "auth";
export const MEMBER_SCENES = ["login", "subscribe", "booster", "open"] as const;
export type MemberScene = (typeof MEMBER_SCENES)[number];
export const MEMBER_DEEP_LINK_MAX_LENGTH = 2048;

export interface MemberDeepLink {
  scene: MemberScene;
  ticket: string | null;
  dc: string | null;
  item: "standard" | "plus" | "booster" | null;
}

export function parseMemberDeepLink(raw: string | null | undefined): MemberDeepLink | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > MEMBER_DEEP_LINK_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${MEMBER_DEEP_LINK_SCHEME}:`) return null;
  if (url.hostname.toLowerCase() !== MEMBER_DEEP_LINK_HOST) return null;
  const sceneRaw = url.searchParams.get("scene") ?? "";
  const scene: MemberScene = (MEMBER_SCENES as readonly string[]).includes(sceneRaw)
    ? (sceneRaw as MemberScene)
    : "open";
  const itemRaw = url.searchParams.get("item");
  const item = itemRaw === "standard" || itemRaw === "plus" || itemRaw === "booster" ? itemRaw : null;
  const ticket = url.searchParams.get("ticket");
  const dc = url.searchParams.get("dc");
  return {
    scene,
    ticket: ticket && ticket.trim() ? ticket.trim() : null,
    dc: ticket && ticket.trim() && dc && dc.trim() ? dc.trim() : null,
    item,
  };
}

export function firstMemberDeepLink(urls: readonly string[] | null | undefined): MemberDeepLink | null {
  if (!urls) return null;
  for (const url of urls) {
    const parsed = parseMemberDeepLink(url);
    if (parsed) return parsed;
  }
  return null;
}

export function canExchange(link: MemberDeepLink | null): link is MemberDeepLink & { ticket: string; dc: string } {
  return Boolean(link && link.ticket && link.dc);
}

export type PoolTier = "good" | "warn" | "low";

export function poolTier(pct: number): PoolTier {
  const value = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  if (value < 10) return "low";
  if (value <= 30) return "warn";
  return "good";
}

export const POOL_TIER_COLORS: Record<PoolTier, string> = {
  good: "#16875b",
  warn: "#e8930c",
  low: "#c53442",
};

export function currentPool(me: MemberMe | null): MemberPool | null {
  if (!me) return null;
  return me.current_pool === "sub" ? me.pools.sub : me.current_pool === "boost" ? me.pools.boost : null;
}

export function bothPoolsEmpty(me: MemberMe | null): boolean {
  if (!me) return false;
  const sub = me.pools.sub?.remaining ?? 0;
  const boost = me.pools.boost?.remaining ?? 0;
  return sub <= 0 && boost <= 0;
}

export function boosterAlive(me: MemberMe | null): boolean {
  return (me?.pools.boost?.remaining ?? 0) > 0;
}

export function subscriptionEnded(me: MemberMe | null): boolean {
  if (!me) return false;
  return me.status === "expired" || me.status === "refunded" || (!me.member && me.status !== "none");
}

export function isRecurring(me: MemberMe | null): boolean {
  return me?.recurring ?? true;
}


export const MEMBER_COPY = {
  get providerDropdownLabel() { return t("member.provider.relayLabel"); },
  get providerDropdownHint() { return t("member.dropdown.hint"); },
  get waitingTitle() { return t("member.waiting.title"); },
  get waitingBody() { return t("member.waiting.body"); },
  get waitingReopenHint() { return t("member.waiting.reopenHint"); },
  get reopenBrowser() { return t("member.waiting.reopenBrowser"); },
  get connected() { return t("member.waiting.connected"); },
  get notSubscribedPrefix() { return t("member.notSubscribed.prefix"); },
  get notSubscribedSuffix() { return t("member.notSubscribed.suffix"); },
  get notSubscribedBody() { return t("member.notSubscribed.body"); },
  get notSubscribedBodyLine2() { return t("member.notSubscribed.bodyLine2"); },
  get openSubscribePage() { return t("member.notSubscribed.openPage"); },
  get alreadyMember() { return t("member.already.headline"); },
  get alreadyMemberBody() { return t("member.already.body"); },
  get alreadyMemberBodyLine2() { return t("member.already.bodyLine2"); },
  get testFailed() { return t("member.testFailed.headline"); },
  get testFailedBody() { return t("member.testFailed.body"); },
  get testFailedBodyLine2() { return t("member.testFailed.bodyLine2"); },
  get retryConnect() { return t("member.testFailed.retry"); },
  get continueLabel() { return t("member.common.continue"); },
  get useByok() { return t("member.common.useByok"); },
  boosterActive: (date: string, pct: number) => t("member.notice.boosterActive", { date, pct }),
  connectionLost: (date: string) => t("member.notice.connectionLost", { date }),
  dunning: (date: string) => t("member.notice.dunning", { date }),
  get quotaExhausted() { return t("member.quota.exhausted"); },
  get quotaPreholdInsufficient() { return t("member.quota.preholdInsufficient"); },
  get noProvider() { return t("member.noProvider.full"); },
  get noProviderShort() { return t("member.noProvider.short"); },
  get remainPrefix() { return t("member.chip.remain"); },
  get endedChipLabel() { return t("member.chip.endedLabel"); },
  get endedChip() { return t("member.chip.ended"); },
  get centerTitle() { return t("member.center.title"); },
  memberActive: (plan: string) => t("member.center.memberActive", { plan }),
  memberCanceled: (plan: string) => t("member.center.memberCanceled", { plan }),
  expiresOn: (date: string) => t("member.center.expiresOn", { date }),
  usableUntil: (date: string) => t("member.center.usableUntil", { date }),
  get quotaPerCycleOnce() { return t("member.center.quotaPerCycleOnce"); },
  cycleStillUsable: (date: string) => t("member.center.cycleStillUsable", { date }),
  get boosterRow() { return t("member.center.boosterRow"); },
  boosterRemain: (pct: number) => t("member.center.boosterRemain", { pct }),
  get manageSubscription() { return t("member.center.manageSubscription"); },
  get renewOrRepurchase() { return t("member.center.renewOrRepurchase"); },
  get resumeSubscription() { return t("member.center.resumeSubscription"); },
  get requestRefund() { return t("member.center.requestRefund"); },
  get boosterBuy() { return t("member.center.boosterBuy"); },
  get boosterBuyBody() { return t("member.center.boosterBuyBody"); },
  get boosterBuyDisabled() { return t("member.center.boosterBuyDisabled"); },
  get accountCard() { return t("member.center.accountCard"); },
  get accountEmail() { return t("member.center.accountEmail"); },
  get accountPlan() { return t("member.center.accountPlan"); },
  planOngoing: (plan: string) => t("member.center.planOngoing", { plan }),
  planOneTime: (plan: string) => t("member.center.planOneTime", { plan }),
  planEndingHere: (plan: string) => t("member.center.planEndingHere", { plan }),
  get logoutButton() { return t("member.logout.button"); },
  get logoutNote() { return t("member.logout.note"); },
  get jwtExpired() { return t("member.jwt.expired"); },
  memberEnded: (plan: string) => t("member.ended.headline", { plan }),
  endedAt: (date: string) => t("member.ended.at", { date }),
  get cycleEnded() { return t("member.ended.cycleEnded"); },
  get resubscribe() { return t("member.ended.resubscribe"); },
  get resubscribeHint() { return t("member.ended.resubscribeHint"); },
  planEnded: (plan: string) => t("member.ended.planEnded", { plan }),
  get notSubscribedTitle() { return t("member.center.notSubscribedTitle"); },
  get notSubscribedCenterBody() { return t("member.center.notSubscribedBody"); },
} as const;

export function maskEmail(email: string): string {
  const value = email.trim();
  const at = value.indexOf("@");
  if (at <= 0) return value || "—";
  const local = value.slice(0, at);
  const domain = value.slice(at);
  const head = local.slice(0, 1);
  return `${head}***${domain}`;
}

export function formatMemberDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function planLabel(plan: MemberMe["plan"]): string {
  if (plan === "standard") return "Standard";
  if (plan === "plus") return "Plus";
  return "—";
}


export type MemberGatewayError =
  | "jwt_expired"
  | "member_required"
  | "quota_exhausted"
  | "quota_prehold_insufficient"
  | "trial_provisioning";

const GATEWAY_ERROR_ALIASES: Record<string, MemberGatewayError> = {
  jwt_expired: "jwt_expired",
  auth_expired: "jwt_expired",
  member_required: "member_required",
  ac_member_required: "member_required",
  quota_exhausted: "quota_exhausted",
  quota_prehold_insufficient: "quota_prehold_insufficient",
  provisioning_in_flight: "trial_provisioning",
};

export function classifyMemberGatewayError(text: string | null | undefined): MemberGatewayError | null {
  const value = typeof text === "string" ? text : "";
  if (!value) return null;
  for (const [alias, code] of Object.entries(GATEWAY_ERROR_ALIASES)) {
    if (value.includes(alias)) return code;
  }
  return null;
}

export function gatewayErrorNotice(code: MemberGatewayError): { tone: "warn" | "error"; text: string } {
  if (code === "quota_exhausted") return { tone: "error", text: MEMBER_COPY.quotaExhausted };
  if (code === "quota_prehold_insufficient") return { tone: "error", text: MEMBER_COPY.quotaPreholdInsufficient };
  if (code === "member_required") return { tone: "error", text: MEMBER_COPY.noProvider };
  if (code === "trial_provisioning") return { tone: "warn", text: "" };
  return { tone: "warn", text: MEMBER_COPY.jwtExpired };
}


export interface MemberChipView {
  email: string | null;
  status: string | null;
  tone: "default" | "warn" | "error";
  relink: boolean;
  kind: "member" | "byok" | "none";
}

type ByokConnection = { providerName: string; connected: boolean; failed?: boolean };

function byokEngineLine(byok: ByokConnection): string {
  if (byok.failed) return t("member.chip.byokFailed", { provider: byok.providerName });
  return t(byok.connected ? "member.chip.byokConnected" : "member.chip.byok", { provider: byok.providerName });
}

export function memberChipView(
  me: MemberMe | null,
  byok: ByokConnection | null,
): MemberChipView {
  if (me) {
    const pool = currentPool(me);
    const pct = pool?.pct ?? 0;
    if (bothPoolsEmpty(me) && subscriptionEnded(me)) {
      return {
        email: maskEmail(me.user.email),
        status: MEMBER_COPY.endedChip,
        tone: "error",
        relink: true,
        kind: "member",
      };
    }
    if (subscriptionEnded(me) && boosterAlive(me)) {
      const boostPct = me.pools.boost?.pct ?? 0;
      return {
        email: maskEmail(me.user.email),
        status: t("member.chip.endedBooster", { pct: boostPct }),
        tone: "warn",
        relink: false,
        kind: "member",
      };
    }
    if (!me.member) {
      return {
        email: maskEmail(me.user.email),
        status: byok ? byokEngineLine(byok) : MEMBER_COPY.noProviderShort,
        tone: byok?.failed ? "error" : "default",
        relink: false,
        kind: "byok",
      };
    }
    return {
      email: maskEmail(me.user.email),
      status: t("member.chip.planRemain", { plan: planLabel(me.plan), pct }),
      tone: poolTier(pct) === "low" ? "error" : poolTier(pct) === "warn" ? "warn" : "default",
      relink: false,
      kind: "member",
    };
  }
  if (byok) {
    return {
      email: null,
      status: byokEngineLine(byok),
      tone: byok.failed ? "error" : "default",
      relink: false,
      kind: "byok",
    };
  }
  return { email: null, status: null, tone: "default", relink: false, kind: "none" };
}
