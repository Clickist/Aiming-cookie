"use client";

import { useEffect, useState } from "react";

import { getCloseToTrayPreference, setDesktopCloseToTray } from "@/lib/desktop";
import type { Locale } from "@/lib/i18n";
import { Panel } from "@/ui/primitives";

const COPY = {
  "zh-CN": {
    title: "关闭窗口时隐藏到系统托盘",
    description: "启用后，关闭主窗口会让 Aiming Cookie 继续在后台运行，采集与收尾任务也会继续。可从托盘菜单重新打开窗口或退出应用。",
    error: "无法应用托盘设置，请重试。",
  },
  "en-US": {
    title: "Close to the system tray",
    description: "When enabled, closing the main window keeps Aiming Cookie running in the background, including capture and cleanup. Use the tray menu to reopen the window or exit the app.",
    error: "Could not apply the tray setting. Try again.",
  },
} satisfies Record<Locale, { title: string; description: string; error: string }>;

export function CloseToTraySetting({ locale }: { locale: Locale }) {
  const copy = COPY[locale];
  const [enabled, setEnabled] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    const saved = getCloseToTrayPreference();
    setEnabled(saved);
    void setDesktopCloseToTray(saved)
      .then(() => {
        if (!disposed) setFailed(false);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      })
      .finally(() => {
        if (!disposed) setReady(true);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const apply = async (next: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      await setDesktopCloseToTray(next);
      setEnabled(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel>
      <h3 className="task6-profile-group-title">{copy.title}</h3>
      <p className="task6-card-desc">{copy.description}</p>
      <div className="task6-toggle-rows">
        <div className="task6-toggle-row">
          <div className="task6-toggle-row-text">
            <span>{copy.title}</span>
          </div>
          <div className="task6-toggle-row-side">
            <input
              aria-label={copy.title}
              checked={enabled}
              disabled={!ready || busy}
              onChange={(event) => void apply(event.target.checked)}
              type="checkbox"
            />
          </div>
        </div>
      </div>
      {failed ? <p className="task6-storage-location-error" role="alert">{copy.error}</p> : null}
    </Panel>
  );
}
