import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";

import { isDesktopRuntime } from "./desktop";

export interface DesktopUpdateProgress {
  contentLength: number | null;
  downloadedBytes: number;
  bytesPerSecond: number;
  finished: boolean;
}

export type DesktopUpdateInstallResult = {
  status: "restart-required";
  relaunch: "returned" | "failed";
};

export interface DesktopUpdate {
  version: string;
  install: (onProgress?: (progress: DesktopUpdateProgress) => void) => Promise<DesktopUpdateInstallResult>;
  restart: () => Promise<void>;
}

export async function installAndRelaunch(
  install: () => Promise<void>,
  relaunchApp: () => Promise<void>,
): Promise<DesktopUpdateInstallResult> {
  await install();
  try {
    await relaunchApp();
    return { status: "restart-required", relaunch: "returned" };
  } catch {
    return { status: "restart-required", relaunch: "failed" };
  }
}

const BYTES_PER_MB = 1048576;

export function formatDownloadedMb(bytes: number): string {
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

export function formatDownloadSpeed(bytesPerSecond: number): string {
  return `${(bytesPerSecond / BYTES_PER_MB).toFixed(1)} MB/s`;
}

export async function checkForDesktopUpdate(): Promise<DesktopUpdate | null> {
  if (!isDesktopRuntime()) return null;
  const update = await check();
  if (!update) return null;
  return {
    version: update.version,
    install: async (onProgress) => {
      let contentLength: number | null = null;
      let downloadedBytes = 0;
      let bytesPerSecond = 0;
      let lastChunkAt: number | null = null;
      return installAndRelaunch(
        () => update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            contentLength = event.data.contentLength ?? null;
          } else if (event.event === "Progress") {
            const now = Date.now();
            downloadedBytes += event.data.chunkLength;
            if (lastChunkAt != null) {
              const seconds = (now - lastChunkAt) / 1000;
              if (seconds > 0) {
                const instant = event.data.chunkLength / seconds;
                bytesPerSecond = bytesPerSecond === 0 ? instant : bytesPerSecond * 0.82 + instant * 0.18;
              }
            }
            lastChunkAt = now;
          }
          onProgress?.({
            contentLength,
            downloadedBytes,
            bytesPerSecond: event.event === "Finished" ? 0 : bytesPerSecond,
            finished: event.event === "Finished",
          });
        }),
        relaunch,
      );
    },
    restart: () => relaunch(),
  };
}
