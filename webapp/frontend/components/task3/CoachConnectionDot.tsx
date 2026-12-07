import { useT } from "@/lib/i18n";
import type { ProviderProfileState } from "@/lib/types";

export function CoachConnectionDot({ capability, failed }: {
  capability: ProviderProfileState | "loading" | "unavailable";
  failed: boolean;
}) {
  const t = useT();
  const state = failed ? "unavailable" : capability;
  const title = failed ? t("coach.capability.connectionFailed")
    : state === "ready" ? t("appshell.status.ready")
    : state === "loading" ? t("appshell.status.loading")
    : state === "unavailable" ? t("appshell.status.unavailable") : t("appshell.status.waiting");
  return <span className="task3-coach-status-dot" data-state={state} title={title} />;
}
