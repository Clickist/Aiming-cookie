import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "coach-read-"));
process.env.DATA_ROOT = dataRoot;

import { executeNativeEloshapes } from "../src/eloshapes-native.ts";
import { executeNativeRead } from "../src/product-commands-native.ts";

test("run.get returns a Run summary from meta.json", () => {
  const runsDir = join(dataRoot, "runs", "7");
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, "meta.json"), JSON.stringify({
    source_key: "source:7",
    scenario: "1wall 6targets small",
    trace_state: "complete",
    finalization_state: "ready",
    stats_calibration: { FOV: 103, DPI: 1600, sensitivity: 1.2, cm_per_360: 51 },
    created_at: "2026-08-13T10:20:30Z",
    updated_at: "2026-08-13T10:21:30Z",
  }));

  const result = executeNativeRead("run.get", { run_ref: "run:7" }, "owner-a");
  assert.equal(result.status, "succeeded");
  assert.equal(result.result_ref, "run:7");
  assert.deepEqual(result.result, {
    id: 7,
    run_ref: "run:7",
    source_key: "source:7",
    scenario: "1wall 6targets small",
    trace_state: "complete",
    finalization_state: "ready",
    stats_calibration: {
      FOV: 103, DPI: 1600, sensitivity: 1.2, cm_per_360: 51,
      scenario: "1wall 6targets small",
      run_ref: "run:7",
    },
    created_at: "2026-08-13T10:20:30Z",
    updated_at: "2026-08-13T10:21:30Z",
  });
});

test("run.list stamps each run's stats_calibration with its own scenario attribution", () => {
  const scenarios: Array<[string, number, number]> = [
    ["smoothsphere", 8, 45],
    ["1wall 6targets small", 9, 80],
  ];
  for (const [scenario, id, sensitivity] of scenarios) {
    const runsDir = join(dataRoot, "runs", String(id));
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, "meta.json"), JSON.stringify({
      source_key: `source:${id}`,
      scenario,
      trace_state: "complete",
      finalization_state: "ready",
      stats_calibration: { FOV: 103, DPI: 1600, sensitivity, cm_per_360: 51 },
      created_at: "2026-08-13T10:20:30Z",
      updated_at: "2026-08-13T10:21:30Z",
    }));
  }
  const result = executeNativeRead("run.list", {}, "owner-a");
  assert.equal(result.status, "succeeded");
  const items = result.result as Array<Record<string, any>>;
  const byRef = new Map(items.map((item) => [item.run_ref, item]));
  assert.deepEqual(
    byRef.get("run:8").stats_calibration,
    { FOV: 103, DPI: 1600, sensitivity: 45, cm_per_360: 51, scenario: "smoothsphere", run_ref: "run:8" },
  );
  assert.deepEqual(
    byRef.get("run:9").stats_calibration,
    { FOV: 103, DPI: 1600, sensitivity: 80, cm_per_360: 51, scenario: "1wall 6targets small", run_ref: "run:9" },
  );
});

test("run.get fails when the run does not exist", () => {
  const result = executeNativeRead("run.get", { run_ref: "run:999" }, "owner-a");
  assert.equal(result.status, "failed");
  assert.equal(result.warning_or_error?.code, "not_found");
});

test("navigation.open reaches the native video-time handler", () => {
  const result = executeNativeRead("navigation.open", {
    target: "video_time",
    analysis_ref: "analysis:13",
    time_ms: 12_500,
  }, "owner-a");
  assert.deepEqual(result, {
    status: "succeeded",
    result: {
      schema_version: "coach_ui_event.v1",
      kind: "video_time",
      analysis_ref: "analysis:13",
      time_ms: 12_500,
    },
  });
});

test("calibration.get reads from config/calibration.json", () => {
  const configDir = join(dataRoot, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "calibration.json"), JSON.stringify({
    cm_per_360: 32.5,
    fov: 106,
    updated_at: "2026-08-13T00:00:00Z",
  }));

  const result = executeNativeRead("calibration.get", {}, "owner-a");
  assert.equal(result.status, "succeeded");
  const cal = result.result as Record<string, unknown>;
  assert.equal(cal.configured, true);
  assert.equal(cal.scope, "device_global");
  assert.deepEqual(cal.values, { cm_per_360: 32.5, fov: 106 });
});

test("calibration.get returns unconfigured when file is absent", () => {
  const calibrationPath = join(dataRoot, "config", "calibration.json");
  rmSync(calibrationPath, { force: true });

  const result = executeNativeRead("calibration.get", {}, "owner-a");
  assert.equal(result.status, "succeeded");
  const calibration = result.result as Record<string, any>;
  assert.equal(calibration.configured, false);
  assert.equal(calibration.scope, "device_global");
  assert.deepEqual(calibration.values, { cm_per_360: null, fov: null });
  assert.equal(calibration.dpi, null);
  assert.equal(calibration.sensitivity, null);
  assert.equal(calibration.updated_at, null);
});

test("eloshapes.query executes against the bundled catalog snapshot", () => {
  const result = executeNativeEloshapes("eloshapes.query", {
    weight_max: 60,
    size_category: ["medium"],
    limit: 5,
  });
  assert.equal(result.status, "succeeded", JSON.stringify(result.warning_or_error));
  const query = result.result as Record<string, unknown>;
  assert.equal(query.schema_version, "eloshapes_query.v1");
  assert.equal(query.snapshot_source, "eloshapes_mouse_catalog_2026-07-31T211736Z");
  assert.ok(typeof query.total_matches === "number" && query.total_matches > 0);
  assert.equal(query.returned, 5);
});

test("eloshapes.query rejects unknown parameter keys", () => {
  const result = executeNativeEloshapes("eloshapes.query", {
    weight_max: 55,
    path: "C:/secret",
    limit: 3,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.warning_or_error?.code, "invalid_parameters");
  assert.match(result.warning_or_error?.message ?? "", /"path"/);
  assert.match(result.warning_or_error?.message ?? "", /weight_max/);
  assert.ok(!JSON.stringify(result).includes("C:/secret"));
});

test("profile.aiming.snapshot reads the owner aiming profile", () => {
  writeFileSync(join(dataRoot, "profile.json"), JSON.stringify({
    contributions: {},
    tombstones: [],
    dimensions: [
      {
        dimension_key: "static_clicking.corrective_count",
        scope: "exact_scenario",
        scope_ref: "scenario:sixshot@1",
        projection: {
          dimension_key: "static_clicking.corrective_count",
          scope: "exact_scenario",
          scope_ref: "scenario:sixshot@1",
          metric_ref: "metric:static_clicking.corrective_count@v1",
          unit: "count",
          observation_count: 2,
          metric_values: [4.0, 2.0],
          metric_summary: { min: 2.0, max: 4.0, mean: 3.0, median: 3.0, stdev: 1.0 },
          current_metric_value: 2.0,
          trend_direction: "unknown",
          analysis_refs: ["analysis:1"],
          supporting_metric_refs: ["metric:static_clicking.corrective_count@v1"],
          counterexample_refs: [],
          candidate_hypothesis_refs: [],
          limitations: ["metric_change_policy_missing"],
        },
      },
    ],
    state: { "owner-snap": { rebuild_state: "clean", updated_at: "2026-08-14T00:00:00Z" } },
  }));
  const result = executeNativeRead("profile.aiming.snapshot", {}, "owner-snap");
  assert.equal(result.status, "succeeded");
  const profile = result.result as Record<string, unknown>;
  assert.equal(profile.schema_version, "aiming_profile.v1");
  assert.equal(profile.owner_ref, "owner-snap");
  assert.equal(profile.profile_ref, "profile-aiming:owner-snap");
  assert.equal(profile.status, "clean");
  assert.equal(profile.updated_at, "2026-08-14T00:00:00Z");
  const dimensions = profile.dimensions as Record<string, unknown>[];
  assert.equal(dimensions.length, 1);
  assert.equal(dimensions[0]!.dimension_key, "static_clicking.corrective_count");
  assert.equal(dimensions[0]!.observation_count, 2);
  assert.equal(dimensions[0]!.unit, "count");
  assert.equal(dimensions[0]!.current_metric_value, 2.0);
  assert.equal(!("projection" in dimensions[0]!), true);
});

test("profile.aiming.snapshot returns a clean profile when unset", () => {
  rmSync(join(dataRoot, "profile.json"), { force: true });
  const result = executeNativeRead("profile.aiming.snapshot", {}, "owner-clean");
  assert.equal(result.status, "succeeded");
  const profile = result.result as Record<string, unknown>;
  assert.equal(profile.status, "clean");
  assert.deepEqual(profile.dimensions, []);
});

test("profile.aiming.snapshot does not leak another owner's state", () => {
  writeFileSync(join(dataRoot, "profile.json"), JSON.stringify({
    contributions: {},
    tombstones: [],
    dimensions: [],
    state: { "someone-else": { rebuild_state: "pending", updated_at: "2026-08-14T00:00:00Z" } },
  }));
  const result = executeNativeRead("profile.aiming.snapshot", {}, "owner-clean");
  const profile = result.result as Record<string, unknown>;
  assert.equal(profile.status, "clean");
  assert.equal(profile.updated_at ?? null, null);
});


function writeTrendFixture(): void {
  const flickingResult = (value: number) => ({
    schema_version: "analysis_result.v2",
    analysis_type: "flicking",
    input_mode: "video_fallback",
    input_snapshot: {
      schema_version: "analysis_input_snapshot.v2",
      scenario: "1wall 6targets small",
      scenario_identity_version: "kovaak_scenario.v1",
    },
    deterministic: {
      metrics: {
        "flick.accuracy_percent": {
          key: "flick.accuracy_percent",
          value,
          unit: "percent",
          availability: "available",
          coverage: 1.0,
          metric_version: "native_flicking.v1",
          classification: "deterministic",
          calibration_ref: "calibration:stats",
        },
      },
    },
    evidence: { coverage: 1.0, alignment: { status: "not_required" } },
  });
  mkdirSync(join(dataRoot, "sessions"), { recursive: true });
  const session = (id: number, status: string, result: unknown) => {
    mkdirSync(join(dataRoot, "analyses", String(id)), { recursive: true });
    writeFileSync(join(dataRoot, "sessions", `${id}.json`), JSON.stringify({
      id, user_id: "owner-a", status, result,
    }));
  };
  session(5, "done", flickingResult(80));
  session(6, "done", flickingResult(90));
  session(7, "running", null);
}

test("history.trend compares analysis results stored in done sessions", () => {
  writeTrendFixture();
  const result = executeNativeRead("history.trend", { metric_key: "flick.accuracy_percent" }, "owner-a");
  assert.equal(result.status, "succeeded");
  const trend = result.result as Record<string, unknown>;
  assert.equal(trend.comparable, true);
  assert.equal(trend.current_session_id, 6);
  assert.equal(trend.baseline_session_id, 5);
  assert.equal(trend.current, 90);
  assert.equal(trend.baseline, 80);
  assert.equal(trend.delta, 10);
  assert.equal(trend.percent_change, 12.5);
});

test("analysis.compare reads both refs from sessions; non-done sessions have no result", () => {
  writeTrendFixture();
  const compare = executeNativeRead("analysis.compare", {
    current_analysis_ref: "analysis:6",
    baseline_analysis_ref: "analysis:5",
    metric_key: "flick.accuracy_percent",
  }, "owner-a");
  assert.equal(compare.status, "succeeded");
  const body = compare.result as Record<string, unknown>;
  assert.equal(body.comparable, true);
  assert.equal(body.current_analysis_ref, "analysis:6");
  assert.equal(body.baseline_analysis_ref, "analysis:5");
  assert.equal(body.delta, 10);

  const running = executeNativeRead("analysis.compare", {
    current_analysis_ref: "analysis:7",
    baseline_analysis_ref: "analysis:5",
    metric_key: "flick.accuracy_percent",
  }, "owner-a");
  assert.equal(running.status, "failed");
  assert.equal(running.warning_or_error?.code, "not_found");
});
