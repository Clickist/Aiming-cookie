(() => {
  const origin = __TASK7_ORIGIN__;
  window.isTauri = true;
  let dialogOpens = 0;
  let callbackSeq = 0;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "fixture-window" } },
    transformCallback(callback) {
      callbackSeq += 1;
      window[`_${callbackSeq}`] = callback;
      return callbackSeq;
    },
    async invoke(command, args) {
      if (command === "desktop_runtime_connection") return { baseUrl: origin, token: "task7-fixture-token", sidecarUrl: origin };
      if (command === "desktop_append_frontend_log") return null;
      if (command === "plugin:window|is_maximized") return false;
      if (command === "plugin:event|listen") return 0;
      if (command === "plugin:event|unlisten") return undefined;
      if (command === "desktop_capture_coordinator_status" || command === "desktop_capture_coordinator_set_enabled") {
        return {
          enabled: true,
          phase: "recording",
          captureSessionId: "capture-fixture",
          kovaakProcessPresent: true,
          windowHandle: 1,
          reason: null,
          raw: { state: "recording", reason: null },
          video: { state: "buffering", reason: null },
        };
      }
      if (command === "scenario_open") {
        const scenarioProfileRef = args && args.scenarioProfileRef;
        if (scenarioProfileRef !== "scenario:static.1wall_6targets_small@1") {
          return {
            status: "scenario_unmapped",
            scenario_profile_ref: null,
            display_name: null,
            message: "该训练项目没有可验证的 KovaaK 场景",
          };
        }
        return {
          status: "scenario_dispatched",
          scenario_profile_ref: scenarioProfileRef,
          display_name: "1wall 6targets small",
          message: "已请求打开 KovaaK，请确认目标场景已加载",
        };
      }
      if (command === "plugin:dialog|open") {
        dialogOpens += 1;
        return dialogOpens === 1 ? "C:\\Task7Fixture\\KovaaK\\stats" : "C:\\Task7Fixture\\KovaaK\\performances";
      }
      if (command === "plugin:app|version") return "0.0.0-fixture";
      throw new Error(`Unhandled desktop fixture command: ${command}`);
    },
    convertFileSrc(path, protocol = "asset") {
      return `http://${protocol}.localhost/${encodeURIComponent(path)}`;
    },
  };
})();
