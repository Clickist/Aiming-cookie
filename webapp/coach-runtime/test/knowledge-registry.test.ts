import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  REGISTRY_SCHEMA_VERSION_V1,
  KnowledgeRegistryError,
  activeScenarioProfileRefs,
  entryRef,
  loadKnowledgeRegistry,
  loadKnowledgeRegistryFromPath,
  resolveKnowledgeEntry,
  validateKnowledgeRegistry,
} from "../src/knowledge-registry.ts";

function loadRawV4(): ReturnType<typeof loadKnowledgeRegistry> {
  return JSON.parse(
    readFileSync(new URL("../../../knowledge/coach/registry.v4.json", import.meta.url), "utf8"),
  ) as ReturnType<typeof loadKnowledgeRegistry>;
}

function loadRawV5(): ReturnType<typeof loadKnowledgeRegistry> {
  return JSON.parse(
    readFileSync(new URL("../../../knowledge/coach/registry.v5.json", import.meta.url), "utf8"),
  ) as ReturnType<typeof loadKnowledgeRegistry>;
}

function loadRawScenarioRegistry(): unknown {
  return JSON.parse(
    readFileSync(new URL("../../../knowledge/scenarios/registry.v1.json", import.meta.url), "utf8"),
  );
}

function loadRawScenarioManifest(): unknown {
  return JSON.parse(
    readFileSync(new URL("../../../knowledge/scenarios/launch-manifest.v1.json", import.meta.url), "utf8"),
  );
}

test("loads the canonical packaged registry without a TypeScript prose copy", () => {
  const registry = loadKnowledgeRegistry();
  assert.equal(registry.schema_version, "coach_knowledge_registry.v3");
  assert.ok(registry.entries.length >= 19);
  assert.match(entryRef(registry.entries[0]), /^knowledge:[a-z0-9._-]+@\d+$/);
});

test("historical refs resolve only against their explicit v1 registry", () => {
  const legacy = loadKnowledgeRegistry("2026-07-14.v1");
  assert.equal(legacy.schema_version, "coach_knowledge_registry.v1");
  const historical = resolveKnowledgeEntry(
    "2026-07-14.v1",
    "knowledge:metric.stopping-corrections.definition@1",
  );
  assert.equal(historical.entry_id, "metric.stopping-corrections.definition");
  assert.throws(
    () => resolveKnowledgeEntry("2026-07-22.v2", "knowledge:metric.stopping-corrections.definition@1"),
    /unknown knowledge entry/,
  );
});

test("validator enforces source/claim and body/settings experimental discipline", () => {
  const registry = structuredClone(loadKnowledgeRegistry("2026-07-14.v1"));
  const body = registry.entries.find((entry) => entry.category === "body_tension_hypothesis");
  if (!body || !("max_claim_level" in body)) throw new Error("missing legacy body entry");
  body.max_claim_level = "community_consensus";
  assert.throws(() => validateKnowledgeRegistry(registry), /experimental/);
});

test("v2 research sources are primary and each section source covers its entry families", () => {
  const registry = structuredClone(loadKnowledgeRegistry("2026-07-28.v3"));
  if (registry.schema_version !== "coach_knowledge_registry.v2") throw new Error("missing v2 registry");
  assert.ok(!registry.sources.some((source) => source.source_ref === "research.task10-assessment"));
  assert.ok(!registry.sources.some((source) => (
    source.source_level === "academic_peer_reviewed"
    && source.author_or_org === "Aiming Cookie research assessment"
  )));

  const source = registry.sources.find((item) => item.source_ref === "community.rawinput-tracking");
  if (!source) throw new Error("missing tracking source");
  source.applicability = ["predictable_tracking"];
  assert.throws(() => validateKnowledgeRegistry(registry), /family scope/);
});

test("v3 scenario prescriptions are explicit and limited to reviewed families", () => {
  const registry = loadKnowledgeRegistry("2026-07-28.v3");
  assert.equal(registry.registry_version, "2026-07-28.v3");
  if (registry.schema_version !== "coach_knowledge_registry.v2") throw new Error("missing v3 registry");
  const expected = new Map([
    ["static.flicking-terminal-control", "scenario:static.1wall_6targets_small@1"],
    ["dynamic.click-error-and-acquisition", "scenario:dynamic.pasu_small_reload@1"],
    ["dynamic.speed-matching-and-reading", "scenario:dynamic.pasu_small_reload@1"],
    ["tracking.predictable-speed-matching", "scenario:tracking.whj_smooth_strafe_sphere_easy@1"],
    ["switching.transition-and-arrival", "scenario:switching.beants_larger@1"],
  ]);
  for (const entry of registry.entries) {
    if (!("scenario_prescription" in entry)) throw new Error("missing scenario prescription");
    const expectedRef = expected.get(entry.entry_id);
    if (!expectedRef) {
      assert.equal(entry.scenario_prescription, "not_applicable");
      continue;
    }
    assert.notEqual(entry.scenario_prescription, "not_applicable");
    if (entry.scenario_prescription === "not_applicable") continue;
    assert.equal(entry.scenario_prescription.scenario_profile_ref, expectedRef);
    assert.equal(entry.scenario_prescription.review_after, "next comparable practice session");
    assert.equal(entry.scenario_prescription.claim_level, "experimental");
    assert.ok(entry.scenario_prescription.practice_condition);
    assert.ok(entry.scenario_prescription.source_refs.length);
  }
});

test("v3 rejects malformed scenario prescriptions", () => {
  const registry = structuredClone(loadKnowledgeRegistry("2026-07-28.v3"));
  if (registry.schema_version !== "coach_knowledge_registry.v2") throw new Error("missing v3 registry");
  const prescribed = registry.entries.find((entry) => entry.entry_id === "static.flicking-terminal-control");
  if (!prescribed || !("scenario_prescription" in prescribed) || prescribed.scenario_prescription === "not_applicable") {
    throw new Error("missing prescribed entry");
  }

  delete (prescribed.scenario_prescription as Partial<typeof prescribed.scenario_prescription>).scenario_profile_ref;
  assert.throws(() => validateKnowledgeRegistry(registry), /scenario_prescription/);
});

test("scenario prescriptions resolve only to canonical active scenario profiles", () => {
  const activeRefs = activeScenarioProfileRefs(
    loadRawScenarioRegistry(),
    loadRawScenarioManifest(),
  );
  assert.ok(activeRefs.has("scenario:static.1wall_6targets_small@1"));

  const pendingManifest = structuredClone(loadRawScenarioManifest()) as {
    entries: Array<{ scenario_profile_ref: string; status: string }>;
  };
  pendingManifest.entries[0].status = "pending_gate";
  assert.ok(!activeScenarioProfileRefs(
    loadRawScenarioRegistry(), pendingManifest,
  ).has(pendingManifest.entries[0].scenario_profile_ref));

  // [2026-10-05] 活跃性校验只约束当前版本：WHJ 退役后其 ref 在当前注册表上
  // 被拒（历史版本的冻结语义见下一条测试）。
  for (const scenarioProfileRef of [
    "scenario:movement.unreviewed@99",
    "scenario:static.retired@1",
    "scenario:static.1wall_6targets_small@99",
    "scenario:tracking.whj_smooth_strafe_sphere_easy@1",
  ]) {
    const registry = structuredClone(loadKnowledgeRegistry());
    if (registry.schema_version !== "coach_knowledge_registry.v3") throw new Error("missing v3 registry");
    const prescribed = registry.entries.find((entry) => entry.entry_id === "static.flicking-terminal-control");
    if (!prescribed || !("scenario_prescription" in prescribed) || prescribed.scenario_prescription === "not_applicable") {
      throw new Error("missing prescribed entry");
    }
    prescribed.scenario_prescription.scenario_profile_ref = scenarioProfileRef;
    assert.throws(() => validateKnowledgeRegistry(registry), /active scenario/);
  }
});

test("historical registries keep frozen scenario prescriptions loadable", () => {
  // [2026-10-05] 历史版本数据零改动：场景退役不追溯重校验历史注册表，
  // v3-v13 当年有效的 WHJ 指向照常加载，其校验也不因今日退役而炸。
  const frozen = structuredClone(loadKnowledgeRegistry("2026-07-28.v3"));
  if (frozen.schema_version !== "coach_knowledge_registry.v2") throw new Error("missing v3 registry");
  const frozenPrescribed = frozen.entries.find((entry) => entry.entry_id === "static.flicking-terminal-control");
  if (!frozenPrescribed || !("scenario_prescription" in frozenPrescribed) || frozenPrescribed.scenario_prescription === "not_applicable") {
    throw new Error("missing prescribed entry");
  }
  frozenPrescribed.scenario_prescription.scenario_profile_ref = "scenario:movement.unreviewed@99";
  validateKnowledgeRegistry(frozen);

  const v13 = loadKnowledgeRegistry("2026-09-20.v13");
  const tracking = v13.entries.find((entry) => entry.entry_id === "tracking.predictable-speed-matching");
  if (!tracking || !("scenario_prescription" in tracking) || tracking.scenario_prescription === "not_applicable") {
    throw new Error("missing v13 tracking prescription");
  }
  assert.equal(
    tracking.scenario_prescription.scenario_profile_ref,
    "scenario:tracking.whj_smooth_strafe_sphere_easy@1",
  );
});

test("v4 loads article-granular community entries with capability boundaries", () => {
  const registry = loadKnowledgeRegistry("2026-07-29.v4");
  assert.equal(registry.schema_version, "coach_knowledge_registry.v3");
  const explanation = registry.entries.find((entry) => entry.entry_id === "community.score-farming-context");
  const experiment = registry.entries.find((entry) => entry.entry_id === "community.friction-and-surface");
  const prescribed = registry.entries.find((entry) => entry.entry_id === "static.flicking-terminal-control");
  if (!explanation || !experiment || !prescribed) throw new Error("missing v4 entries");
  assert.deepEqual(explanation.supported_uses, ["explanation_only"]);
  assert.equal(explanation.cue, undefined);
  assert.deepEqual(experiment.supported_uses, [
    "explanation_only", "diagnosis_support", "candidate_experiment",
  ]);
  assert.notEqual(experiment.cue, "not_applicable");
  assert.equal(experiment.near_transfer_retest, undefined);
  assert.deepEqual(prescribed.supported_uses, [
    "explanation_only", "diagnosis_support", "candidate_experiment", "scenario_prescription",
  ]);
  assert.notEqual(prescribed.scenario_prescription, "not_applicable");
  assert.deepEqual(validateKnowledgeRegistry(registry), registry);
});

test("v4 versions migrated entries without changing community entry refs", () => {
  const v3 = loadKnowledgeRegistry("2026-07-28.v3");
  const v4 = loadKnowledgeRegistry("2026-07-29.v4");
  const migratedIds = new Set(v3.entries.map((entry) => entry.entry_id));

  for (const entry of v4.entries) {
    assert.equal(entry.entry_version, migratedIds.has(entry.entry_id) ? 2 : 1);
  }
  assert.equal(
    new Set(v3.entries.map(entryRef)).intersection(new Set(v4.entries.map(entryRef))).size,
    0,
  );
});

test("v4 TypeScript validator matches the shared size and unsafe-text boundaries", () => {
  const manySources = structuredClone(loadRawV4());
  if (!manySources.sources?.[0]) throw new Error("missing source template");
  while (manySources.sources.length < 257) {
    manySources.sources.push({
      ...structuredClone(manySources.sources[0]),
      source_ref: `community.synthetic.source-${manySources.sources.length}`,
    });
  }
  assert.doesNotThrow(() => validateKnowledgeRegistry(manySources));

  const manyTopics = structuredClone(loadRawV4());
  manyTopics.entries[0].topics = Array.from({ length: 33 }, (_, index) => `topic.${index}`);
  assert.doesNotThrow(() => validateKnowledgeRegistry(manyTopics));

  const unsafe = structuredClone(loadRawV4());
  if (!("definition" in unsafe.entries[0])) throw new Error("missing v4 definition");
  unsafe.entries[0].definition.text = "api_key=supersecret";
  assert.throws(() => validateKnowledgeRegistry(unsafe), /unsafe text/);

  const blank = structuredClone(loadRawV4());
  if (!("definition" in blank.entries[0])) throw new Error("missing v4 definition");
  blank.entries[0].definition.text = "   ";
  assert.throws(() => validateKnowledgeRegistry(blank), /bounded text/);

  const longListText = structuredClone(loadRawV4());
  if (!("alternative_explanations" in longListText.entries[0])) throw new Error("missing v4 prose list");
  longListText.entries[0].alternative_explanations[0] = "x".repeat(501);
  assert.throws(() => validateKnowledgeRegistry(longListText), /length|bounded text/);

  const invalidAlias = structuredClone(loadRawV4());
  invalidAlias.signal_aliases["bad?alias"] = "canonical.signal";
  assert.throws(() => validateKnowledgeRegistry(invalidAlias), /signal alias/);
});

test("v4 rejects malformed capability prefixes and forbidden fields", () => {
  const invalidPrefix = structuredClone(loadKnowledgeRegistry("2026-07-29.v4"));
  const experiment = invalidPrefix.entries.find((entry) => entry.entry_id === "community.friction-and-surface");
  if (!experiment) throw new Error("missing experiment entry");
  experiment.supported_uses = ["candidate_experiment"];
  assert.throws(() => validateKnowledgeRegistry(invalidPrefix), /capability|supported_uses/);

  const forbidden = structuredClone(loadKnowledgeRegistry("2026-07-29.v4"));
  const explanation = forbidden.entries.find((entry) => entry.entry_id === "community.score-farming-context");
  if (!explanation) throw new Error("missing explanation entry");
  explanation.cue = {
    section_ref: "community.score-farming-context.cue",
    claim_level: "community_practice",
    source_refs: ["community.rawinput.article.scorefarm"],
    text: "unexpected cue",
  };
  assert.throws(() => validateKnowledgeRegistry(forbidden), /forbidden|capability/);
});

test("v5 adds only revisable mouse-fit and input-latency differential intake", () => {
  const registry = loadKnowledgeRegistry("2026-08-06.v5");
  assert.equal(registry.registry_version, "2026-08-06.v5");
  assert.deepEqual(validateKnowledgeRegistry(loadRawV5()), registry);
  const sources = new Map(registry.sources.map((source) => [source.source_ref, source]));
  assert.deepEqual(sources.get("research.mouse-shape-ergonomics")?.supports_sections, ["mechanisms"]);
  assert.deepEqual(sources.get("research.cursor-latency-tracking")?.supports_sections, ["mechanisms"]);

  for (const entryId of [
    "hypothesis.mouse-fit-differential-intake",
    "hypothesis.input-latency-differential-intake",
  ]) {
    const entry = registry.entries.find((candidate) => candidate.entry_id === entryId);
    if (!entry || !("quality_prerequisites" in entry)) throw new Error(`missing ${entryId}`);
    assert.deepEqual(entry.supported_uses, [
      "explanation_only", "diagnosis_support", "candidate_experiment",
    ]);
    assert.ok(entry.quality_prerequisites.includes("user_report_available"));
    assert.ok(entry.alternative_explanations.length > 0);
    assert.ok(entry.counterevidence.length > 0);
    assert.notEqual(entry.cue, "not_applicable");
    assert.notEqual(entry.matched_retest, "not_applicable");
    assert.notEqual(entry.stop_adjust_rule, "not_applicable");
    assert.deepEqual(entry.definition.source_refs, ["product.problem-hypothesis-spec"]);
    if (entry.stop_adjust_rule === "not_applicable") continue;
    assert.match(entry.stop_adjust_rule.map((section) => section.text).join(" "), /pain/i);
  }
  const latency = registry.entries.find((entry) => entry.entry_id === "hypothesis.input-latency-differential-intake");
  if (!latency || !("definition" in latency)) throw new Error("missing latency entry");
  assert.match(latency.definition.text, /^Cursor or visual-feedback delay/);
});

test("v6 adds reviewed community practice without device recommendations", () => {
  const registry = loadKnowledgeRegistry("2026-08-06.v6");
  assert.equal(registry.registry_version, "2026-08-06.v6");
  assert.deepEqual(validateKnowledgeRegistry(registry), registry);
  const efficiency = registry.entries.find((entry) => entry.entry_id === "community.aim-efficiency-framework");
  const practice = registry.entries.find((entry) => entry.entry_id === "community.practice-intent-and-autopilot");
  const tension = registry.entries.find((entry) => entry.entry_id === "hypothesis.tension-management");
  if (!efficiency || !practice || !tension) throw new Error("missing v6 community entries");
  assert.deepEqual(efficiency.supported_uses, ["explanation_only"]);
  assert.deepEqual(practice.supported_uses, ["explanation_only"]);
  const tempo = registry.entries.find((entry) => entry.entry_id === "community.qiluno.distance-adaptive-click-tempo");
  const timing = registry.entries.find((entry) => entry.entry_id === "community.qiluno.confirmation-timing-schools");
  const reset = registry.entries.find((entry) => entry.entry_id === "community.qiluno.reset-as-continuity");
  const reactive = registry.entries.find((entry) => entry.entry_id === "tracking.reactive-change-response");
  const smoothness = registry.entries.find((entry) => entry.entry_id === "tracking.control-smoothness");
  if (!tempo || !timing || !reset || !reactive || !smoothness) throw new Error("missing Qiluno community entries");
  assert.deepEqual(tempo.supported_uses, ["explanation_only"]);
  assert.match(tempo.definition.text, /near targets/i);
  assert.match(JSON.stringify(timing), /settled/i);
  assert.match(JSON.stringify(timing), /deceleration/i);
  assert.match(JSON.stringify(timing), /single universally correct/i);
  assert.match(reset.forbidden_inferences.join(" "), /user report/i);
  for (const entry of [tempo, timing, reset]) {
    for (const field of ["cue", "dose_guardrail", "matched_retest", "near_transfer_retest", "stop_adjust_rule", "scenario_prescription"]) {
      assert.ok(!(field in entry));
    }
  }
  assert.match(reactive.scope.text, /has not changed/i);
  assert.match(smoothness.mechanisms.at(-1)?.text ?? "", /continuous reading/i);
  const staticSource = registry.sources.find((source) => source.source_ref === "community.qiluno.bilibili.static-guide");
  assert.equal(staticSource?.author_or_org, "天才烧酒琪露诺");
  assert.equal(staticSource?.source_level, "coach_first_party");
  assert.equal(staticSource?.published_at, "2024-03-10");
  assert.match(staticSource?.locator ?? "", /BV1Xt421L72J/);
  for (const entry of [reactive, smoothness]) assert.equal(entry.entry_version, 2);
  assert.equal(tension.entry_version, 3);
  assert.ok(tension.mechanisms.some((section) => /arm/i.test(section.text) && /wrist/i.test(section.text)));
  assert.ok(!JSON.stringify(registry).match(/\b(?:logitech|wooting|op1|gpx)\b/i));
  assert.ok(!JSON.stringify(registry).match(/90%|94%|转化率97|One War/i));
});

test("v5 remains loadable after v6 is packaged", () => {
  assert.equal(loadKnowledgeRegistry("2026-08-06.v5").registry_version, "2026-08-06.v5");
});

test("v8 adds the x76 wiki community batch", () => {
  const registry = loadKnowledgeRegistry("2026-08-16.v8");
  assert.equal(registry.registry_version, "2026-08-16.v8");
  assert.equal(registry.entries.length, 37);
  assert.ok(registry.sources.some((source) => source.source_ref === "community.x76-wiki"));

  const scoring = registry.entries.find(
    (entry) => entry.entry_id === "community.accuracy-multiplied-scoring",
  );
  if (!scoring) throw new Error("missing v8 scoring entry");
  assert.deepEqual(scoring.signals, ["score up accuracy down"]);
  assert.deepEqual(scoring.supported_uses, ["explanation_only", "diagnosis_support"]);

  const strafe = registry.entries.find(
    (entry) => entry.entry_id === "community.strafe-relative-speed-ladder",
  );
  if (!strafe) throw new Error("missing v8 strafe entry");
  assert.deepEqual(strafe.supported_uses, ["explanation_only"]);
  assert.equal(strafe.cue, undefined);

  const bardpill = registry.entries.find(
    (entry) => entry.entry_id === "community.bardpill-accuracy-anchored-progression",
  );
  if (!bardpill) throw new Error("missing v8 bardpill entry");
  assert.deepEqual(bardpill.supported_uses, [
    "explanation_only", "diagnosis_support", "candidate_experiment", "scenario_prescription",
  ]);
  assert.notEqual(bardpill.scenario_prescription, "not_applicable");

  // Audit M2: the restored throughput entry serves the emitted signal.
  const fitts = registry.entries.find(
    (entry) => entry.entry_id === "research.speed-precision.fitts",
  );
  if (!fitts) throw new Error("missing v8 fitts entry");
  assert.deepEqual(fitts.signals, ["throughput below reference"]);

  // Fold-ins bumped their entry versions and kept unique ids.
  for (const entryId of ["static.flicking-terminal-control", "switching.transition-and-arrival"]) {
    const entry = registry.entries.find((item) => item.entry_id === entryId);
    if (!entry) throw new Error(`missing ${entryId}`);
    assert.equal(entry.entry_version, 3);
  }
  // Only the fold-in entries were bumped; the other 15 v7 refs survive unchanged.
  const v7 = loadKnowledgeRegistry("2026-08-15.v7");
  const survivors = new Set(v7.entries.map(entryRef)).intersection(new Set(registry.entries.map(entryRef)));
  assert.equal(survivors.size, 11);
  for (const entry of v7.entries) {
    const bumped = [
      "hypothesis.tension-management", "community.qiluno.confirmation-timing-schools",
      "community.qiluno.reset-as-continuity", "dynamic.speed-matching-and-reading",
      "tracking.predictable-speed-matching", "community.adaptive-mouse-grip",
      "community.difficulty-refinement-and-stress-test", "community.score-farming-context",
      "community.aim-trainer-transfer", "static.flicking-terminal-control",
      "dynamic.click-error-and-acquisition", "switching.transition-and-arrival",
      "tracking.control-smoothness", "tracking.reactive-change-response",
      "switching.selection-observable-only", "community.task-specific-sensitivity",
    ].includes(entry.entry_id);
    assert.equal(survivors.has(entryRef(entry)), !bumped);
  }
});

test("v9 corrects the reversed cm/360 direction wording", () => {
  const registry = loadKnowledgeRegistry("2026-08-20.v9");
  assert.equal(registry.registry_version, "2026-08-20.v9");
  assert.equal(registry.entries.length, 37);

  const overshoot = registry.entries.find(
    (entry) => entry.entry_id === "community.overshoot-sensitivity-trigger",
  );
  if (!overshoot || !overshoot.cue) throw new Error("missing overshoot cue");
  assert.match(overshoot.cue.text, /one recorded higher cm\/360/);
  const force = overshoot.mechanisms.find((section) =>
    section.section_ref.endsWith("force-calibration"));
  if (!force) throw new Error("missing force-calibration mechanism");
  assert.match(force.text, /raising cm\/360 \(lowering sensitivity\)/);

  const reset = registry.entries.find(
    (entry) => entry.entry_id === "community.qiluno.reset-as-continuity",
  );
  if (!reset) throw new Error("missing reset entry");
  const foldIn = reset.mechanisms.find((section) =>
    section.section_ref.endsWith("x76-reset-conditions"));
  if (!foldIn) throw new Error("missing x76-reset-conditions mechanism");
  assert.match(foldIn.text, /higher cm\/360 spends more pad per turn/);

  const taskSpecific = registry.entries.find(
    (entry) => entry.entry_id === "community.task-specific-sensitivity",
  );
  if (!taskSpecific) throw new Error("missing task-specific-sensitivity entry");
  assert.match(
    taskSpecific.definition.text,
    /a larger value means lower and a smaller value means higher sensitivity/,
  );

  // v8 stays loadable as history after v9 is packaged.
  assert.equal(loadKnowledgeRegistry("2026-08-16.v8").registry_version, "2026-08-16.v8");
});

test("v10 coach capability entries stay loadable with an explicit version", () => {
  const registry = loadKnowledgeRegistry("2026-09-09.v10");
  assert.equal(registry.registry_version, "2026-09-09.v10");
  assert.equal(registry.entries.length, 45);
  assert.equal(registry.sources!.length, 75);

  const newIds = [
    "ergonomics.desk-monitor-selfcheck",
    "ergonomics.compensatory-strain-and-hand-pain",
    "ergonomics.rehab-to-specific-ramp",
    "community.arm-first-sensitivity-fitting",
    "community.joint-role-division-and-isolation",
    "practice.subcategory-daily-rotation",
    "practice.benchmark-diagnose-then-isolate",
    "practice.smoothness-sweep",
  ];
  for (const id of newIds) {
    const entry = registry.entries.find((item) => item.entry_id === id);
    if (!entry || entry.status !== "active") throw new Error(`missing v10 entry ${id}`);
    assert.deepEqual(entry.supported_uses, [
      "explanation_only", "diagnosis_support", "candidate_experiment",
    ]);
    for (const field of ["cue", "dose_guardrail", "matched_retest", "stop_adjust_rule"] as const) {
      const value = (entry as Record<string, unknown>)[field];
      if (value === undefined || value === "not_applicable") {
        throw new Error(`v10 entry ${id} lacks ${field}`);
      }
    }
    assert.ok(!("scenario_prescription" in entry), id);
  }

  // Body entries stay advice-layer: sections never exceed community_practice,
  // and the stop rule leads with the medical red line.
  for (const id of newIds.slice(0, 3)) {
    const entry = registry.entries.find((item) => item.entry_id === id)!;
    const sections = [
      entry.definition, entry.scope, entry.expected_direction, ...entry.mechanisms,
      ...(entry.cue && entry.cue !== "not_applicable" ? [entry.cue] : []),
      ...(entry.dose_guardrail && entry.dose_guardrail !== "not_applicable" ? entry.dose_guardrail : []),
      ...(entry.stop_adjust_rule && entry.stop_adjust_rule !== "not_applicable" ? entry.stop_adjust_rule : []),
    ];
    for (const section of sections) {
      assert.ok(
        section.claim_level === "community_practice" || section.claim_level === "experimental",
        `${id}: ${section.section_ref}`,
      );
    }
    const stopText = entry.stop_adjust_rule && entry.stop_adjust_rule !== "not_applicable"
      ? entry.stop_adjust_rule.map((section) => section.text).join(" ")
      : "";
    assert.match(stopText, /numbness/);
    assert.match(stopText, /not medical advice/);
  }

  // tension-management keeps its cue-not-measurement boundary at @5.
  const tension = registry.entries.find(
    (entry) => entry.entry_id === "hypothesis.tension-management",
  );
  if (!tension) throw new Error("missing tension entry");
  assert.equal(tension.entry_version, 5);
  assert.ok(tension.mechanisms.some((section) =>
    section.section_ref.endsWith("mechanism.subjective-scale")));
  assert.ok(tension.mechanisms.some((section) =>
    section.section_ref.endsWith("mechanism.two-force-model")));
  assert.match(tension.definition.text, /not a measurement/);

  // v9 stays loadable as history after v10 is packaged.
  assert.equal(loadKnowledgeRegistry("2026-08-20.v9").registry_version, "2026-08-20.v9");
});

test("v11 closes the signal gaps when loaded as history", () => {
  const registry = loadKnowledgeRegistry("2026-09-10.v11");
  assert.equal(registry.registry_version, "2026-09-10.v11");
  assert.equal(registry.entries.length, 51);
  assert.equal(registry.sources!.length, 92);

  const newIds = [
    "community.continuous-braking-cue",
    "community.peak-position-two-phase",
    "community.wide-wall-speed-progression",
    "community.predictable-path-control",
    "hypothesis.directional-bias-external-causes",
    "static.path-directness",
  ];
  for (const id of newIds) {
    const entry = registry.entries.find((item) => item.entry_id === id);
    if (!entry || entry.status !== "active") throw new Error(`missing v11 entry ${id}`);
    assert.equal(entry.entry_version, 1);
    assert.deepEqual(entry.supported_uses, [
      "explanation_only", "diagnosis_support", "candidate_experiment",
    ]);
    for (const field of ["cue", "dose_guardrail", "matched_retest", "stop_adjust_rule"] as const) {
      const value = (entry as Record<string, unknown>)[field];
      if (value === undefined || value === "not_applicable") {
        throw new Error(`v11 entry ${id} lacks ${field}`);
      }
    }
    assert.ok(!("scenario_prescription" in entry), id);
  }

  // Each gap signal lands on its planned entry; linearity carries both decel
  // signals and the revived academic section stays research_supported.
  const byId = new Map(registry.entries.map((entry) => [entry.entry_id, entry]));
  const braking = byId.get("community.continuous-braking-cue")!;
  assert.deepEqual(braking.signals, ["linearity high", "decel_frac high", "decel_frac low"]);
  assert.ok(braking.metric_refs.includes("metric:linearity"));
  assert.ok(braking.metric_refs.includes("metric:decel_frac"));
  const peak = byId.get("community.peak-position-two-phase")!;
  assert.deepEqual(peak.signals.sort(), ["peak_position high", "peak_position low"]);
  const timeStructure = peak.mechanisms.find((section) =>
    section.section_ref.endsWith("mechanism.time-structure"));
  if (!timeStructure) throw new Error("missing time-structure mechanism");
  assert.equal(timeStructure.claim_level, "research_supported");
  assert.deepEqual(
    new Set(timeStructure.source_refs),
    new Set(["research.woodworth-1899", "research.becker-2020-aiming-kinematics"]),
  );
  for (const [signal, id] of [
    ["peak_speed below reference", "community.wide-wall-speed-progression"],
    ["accuracy low", "community.predictable-path-control"],
    ["avg error high", "hypothesis.directional-bias-external-causes"],
    ["path_efficiency low", "static.path-directness"],
  ] as const) {
    assert.ok(byId.get(id)!.signals.includes(signal), `${id}: ${signal}`);
  }

  // Wiring upgrades: tension @6 carries ptc high, overshoot @2 sensitivity high.
  const tension = byId.get("hypothesis.tension-management")!;
  assert.equal(tension.entry_version, 6);
  assert.deepEqual(tension.signals, ["tension hypothesis", "ptc high"]);
  assert.ok(tension.metric_refs.includes("metric:ptc"));
  const overshoot = byId.get("community.overshoot-sensitivity-trigger")!;
  assert.equal(overshoot.entry_version, 2);
  assert.deepEqual(overshoot.signals, ["persistent overshoot reported", "sensitivity high"]);

  // The 27 v10 corpus sources keep their backfilled publish dates.
  const sources = new Map(registry.sources!.map((source) => [source.source_ref, source]));
  assert.equal(sources.get("community.keli.qianlima.rushia-analysis")?.published_at, "2026-09-07");
  assert.equal(sources.get("community.mattyow.bilibili.scucchi-smoothness")?.published_at, "2024-01-26");

  // v10 stays loadable as history after v11 is packaged.
  assert.equal(loadKnowledgeRegistry("2026-09-09.v10").registry_version, "2026-09-09.v10");
});

test("v12 intake keeps the 51 v11 entries and adds 60 corpus prescriptions", () => {
  const registry = loadKnowledgeRegistry("2026-10-04.v14");
  assert.equal(registry.registry_version, "2026-10-04.v14");
  assert.equal(registry.schema_version, "coach_knowledge_registry.v3");
  assert.equal(registry.entries.length, 118);
  assert.equal(registry.sources!.length, 135);

  const previous = loadKnowledgeRegistry("2026-09-12.v12");
  // v13 keeps the v12 corpus untouched (append-only discipline).
  const v13 = loadKnowledgeRegistry("2026-09-20.v13");
  assert.deepEqual(v13.entries.slice(0, previous.entries.length), previous.entries);
  // v14 is the knowledge-audit remediation: same entry set; only the audited
  // definition/scope/cue texts differ (migrations/2026-10-04-v13-to-v14-audit.json).
  const audit = JSON.parse(
    readFileSync(new URL("../../../knowledge/coach/migrations/2026-10-04-v13-to-v14-audit.json", import.meta.url), "utf8"),
  ) as { amended_entry_ids: string[] };
  const amended = new Set(audit.amended_entry_ids);
  assert.equal(registry.entries.length, v13.entries.length);
  for (let i = 0; i < v13.entries.length; i += 1) {
    const oldEntry = v13.entries[i];
    const newEntry = registry.entries[i];
    assert.equal(newEntry.entry_id, oldEntry.entry_id);
    if (oldEntry.entry_id === "tracking.predictable-speed-matching") {
      // [2026-10-05] WHJ 判型锚点退役：处方场景指向按既有三档语义降级——
      // 移出"本机可开"（结构化 scenario_prescription 与它锚定的
      // near_transfer_retest 随能力档退役），处方知识主体逐字节保留。
      for (const key of Object.keys(oldEntry)) {
        if (key === "supported_uses" || key === "scenario_prescription" || key === "near_transfer_retest") continue;
        assert.deepEqual(newEntry[key as keyof typeof newEntry], oldEntry[key as keyof typeof oldEntry], `${oldEntry.entry_id}.${key}`);
      }
      assert.deepEqual(newEntry.supported_uses, [
        "explanation_only", "diagnosis_support", "candidate_experiment",
      ]);
      assert.ok(!("scenario_prescription" in newEntry));
      assert.ok(!("near_transfer_retest" in newEntry));
      continue;
    }
    if (amended.has(oldEntry.entry_id)) continue;
    assert.deepEqual(newEntry, oldEntry, oldEntry.entry_id);
  }
  for (const id of amended) {
    const oldEntry = v13.entries.find((entry) => entry.entry_id === id);
    const newEntry = registry.entries.find((entry) => entry.entry_id === id);
    assert.ok(oldEntry && newEntry, id);
    for (const key of Object.keys(oldEntry)) {
      if (key === "definition" || key === "scope" || key === "cue") continue;
      assert.deepEqual(newEntry[key as keyof typeof newEntry], oldEntry[key as keyof typeof oldEntry], `${id}.${key}`);
    }
  }
  assert.deepEqual(registry.signal_aliases, previous.signal_aliases);

  const prescriptions = registry.entries.filter((entry) =>
    entry.entry_id.startsWith("prescription."));
  assert.equal(prescriptions.length, 60);
  assert.equal(new Set(prescriptions.map((entry) => entry.entry_id)).size, 60);

  for (const entry of prescriptions) {
    assert.equal(entry.status, "active");
    assert.equal(entry.entry_version, 1);
    assert.equal(entry.category, "training_cue");
    assert.ok(entry.topics.length > 0);
    assert.ok(entry.family_scope.length > 0);
    assert.deepEqual(entry.supported_uses, [
      "explanation_only", "diagnosis_support", "candidate_experiment",
    ]);
    assert.equal(entry.sources.length, 1);
    assert.ok(entry.mechanisms.length > 0);
    const provenance = entry.mechanisms[0].text;
    assert.match(provenance, /出处：/);
    assert.match(provenance, /原文引用：/);
    assert.ok(entry.limitations.some((item) => item.includes("置信度")), entry.entry_id);
    assert.match(entry.scope.text, /场景可用性：/);
  }

  // P030 resolves local + official + unresolved together.
  const overflick = prescriptions.find((entry) =>
    entry.entry_id === "prescription.p030.static-clicking-terminal-control");
  if (!overflick) throw new Error("missing P030 prescription entry");
  assert.match(overflick.scope.text, /本机可开：/);
  assert.match(overflick.scope.text, /官方库：/);
  assert.match(overflick.scope.text, /未解析：/);
  assert.match(overflick.scope.text, /转写存疑，未对应到官方场景/);

  // v11 stays loadable as history after v12 is packaged.
  assert.equal(loadKnowledgeRegistry("2026-09-10.v11").registry_version, "2026-09-10.v11");
});

test("v15 adds the reading_scope sub-axis; everything else carries over from v14", () => {
  // v15 是 Tile Frenzy 停稳错配审计的施工单 #1：可选 reading_scope 图语义
  // 子轴（白名单语义，缺席=不限读图），打标 8 条停稳类 + metronome 节拍条目
  // （migrations/2026-10-07-v14-to-v15-audit.json）。entry_version 全部不动
  // ——诊断引用面钉着 knowledge:static.flicking-terminal-control@3。
  const registry = loadKnowledgeRegistry();
  assert.equal(registry.registry_version, "2026-10-07.v15");
  assert.equal(registry.schema_version, "coach_knowledge_registry.v3");
  assert.equal(registry.entries.length, 118);
  const v14 = loadKnowledgeRegistry("2026-10-04.v14");
  const audit = JSON.parse(
    readFileSync(
      new URL("../../../knowledge/coach/migrations/2026-10-07-v14-to-v15-audit.json", import.meta.url),
      "utf8",
    ),
  ) as {
    amended_entry_ids: string[];
    reading_scope_assignment: Record<string, string[]>;
    evaluated_not_amended_entry_ids: string[];
  };
  const amended = new Set(audit.amended_entry_ids);

  // Audited set 之外逐字节承自 v14（含 v14 当日已冻结的 Pokey Bowl/标注修订）。
  for (const old of v14.entries) {
    const fresh = registry.entries.find((entry) => entry.entry_id === old.entry_id);
    assert.ok(fresh, old.entry_id);
    if (old.entry_id === "community.accuracy-multiplied-scoring") {
      assert.match(fresh.definition.text, /base score calculated by the scenario rules/);
      assert.match(fresh.scope.text, /scenario_reading\.json.*ScorePerKill.*official Stats score/);
      assert.deepEqual(fresh, {
        ...old,
        definition: { ...old.definition, text: fresh.definition.text },
        scope: { ...old.scope, text: fresh.scope.text },
      });
    } else if (!amended.has(old.entry_id)) {
      assert.deepEqual(fresh, old, old.entry_id);
    }
  }

  // Amended entries: only reading_scope (+ its scope-text declaration) moves;
  // no other field and no entry_version bump.
  for (const old of v14.entries) {
    if (!amended.has(old.entry_id)) continue;
    const fresh = registry.entries.find((entry) => entry.entry_id === old.entry_id)!;
    assert.equal(fresh.entry_version, old.entry_version, old.entry_id);
    for (const key of Object.keys(old)) {
      if (key === "scope") continue;
      assert.deepEqual(
        fresh[key as keyof typeof fresh],
        old[key as keyof typeof old],
        `${old.entry_id}.${key}`,
      );
    }
    assert.deepEqual(fresh.reading_scope, audit.reading_scope_assignment[old.entry_id], old.entry_id);
    assert.ok(fresh.scope.text.startsWith(old.scope.text), old.entry_id);
  }

  // 仲裁锚点：停稳派 cue 只在精瞄读图出场；节拍配速法带速度吞吐优先。
  const braking = registry.entries.find((entry) =>
    entry.entry_id === "community.continuous-braking-cue");
  assert.ok(braking && braking.reading_scope);
  assert.deepEqual(braking.reading_scope, ["precision_terminal"]);
  const metronome = registry.entries.find((entry) =>
    entry.entry_id === "community.aimwiki.metronome-pacing-method");
  assert.ok(metronome && metronome.reading_scope);
  assert.deepEqual(metronome.reading_scope, ["speed_throughput", "precision_terminal"]);
  assert.match(metronome.scope.text, /速度吞吐型读图优先教案/);

  // 张力自查条目经评估不打标：不是收尾确认教学法，速度吞吐图上仍要可用。
  const tension = registry.entries.find((entry) =>
    entry.entry_id === "community.aimwiki.tension-screen-signs-and-drills");
  assert.ok(tension);
  assert.ok(!("reading_scope" in tension));
  assert.deepEqual(audit.evaluated_not_amended_entry_ids, [tension.entry_id]);

  // v14 stays loadable as history after v15 is packaged.
  assert.equal(loadKnowledgeRegistry("2026-10-04.v14").registry_version, "2026-10-04.v14");
});

test("v15 validator rejects unknown reading_scope values", () => {
  const malformed = structuredClone(loadKnowledgeRegistry("2026-10-04.v14"));
  const target = malformed.entries.find((item) => item.entry_id === "static.flicking-terminal-control");
  assert.ok(target);
  (target as Record<string, unknown>).reading_scope = ["throughput_only"];
  assert.throws(() => validateKnowledgeRegistry(malformed), /reading_scope is invalid/);
});

/** Minimal valid v3-shaped third-party pack registry (inline fixture). */
function packRegistryFixture(registryVersion: string): Record<string, unknown> {
  return {
    schema_version: "coach_knowledge_registry.v3",
    registry_version: registryVersion,
    signal_aliases: {},
    sources: [
      {
        source_ref: "community.example-guide",
        source_level: "community_consensus",
        title: "Example community guide",
        author_or_org: "Example community",
        published_at: null,
        retrieved_at: "2026-09-20",
        locator: "https://example.invalid/guide",
        applicability: ["all_families"],
        supports_sections: ["definition", "scope", "expected_direction", "mechanisms"],
      },
    ],
    entries: [
      {
        entry_id: "community.example-note",
        entry_version: 1,
        status: "active",
        category: "mechanism",
        topics: ["example.topic"],
        signals: ["sparc low"],
        metric_refs: ["metric:sparc"],
        family_scope: ["static_clicking"],
        observation_refs: [],
        quality_prerequisites: [],
        definition: {
          section_ref: "community.example-note.definition",
          claim_level: "community_consensus",
          source_refs: ["community.example-guide"],
          text: "Example definition text.",
        },
        scope: {
          section_ref: "community.example-note.scope",
          claim_level: "community_consensus",
          source_refs: ["community.example-guide"],
          text: "Scope text.",
        },
        expected_direction: {
          section_ref: "community.example-note.expected-direction",
          claim_level: "community_consensus",
          source_refs: ["community.example-guide"],
          text: "higher_better",
        },
        mechanisms: [
          {
            section_ref: "community.example-note.mechanisms",
            claim_level: "community_consensus",
            source_refs: ["community.example-guide"],
            text: "Example mechanism.",
          },
        ],
        alternative_explanations: ["Alternative explanation."],
        forbidden_inferences: ["Forbidden inference."],
        limitations: ["Example limitation."],
        counterevidence: ["Example counterevidence."],
        sources: ["community.example-guide"],
        supported_uses: ["explanation_only"],
      },
    ],
  };
}

test("loadKnowledgeRegistryFromPath validates and caches a third-party pack registry", () => {
  const dir = mkdtempSync(join(tmpdir(), "coach-pack-registry-"));
  const registryPath = join(dir, "registry.json");
  writeFileSync(registryPath, JSON.stringify(packRegistryFixture("com.example.good@1.0.0")), "utf-8");

  const loaded = loadKnowledgeRegistryFromPath(registryPath);
  assert.equal(loaded.schema_version, "coach_knowledge_registry.v3");
  assert.equal(loaded.registry_version, "com.example.good@1.0.0");
  assert.equal(loaded.entries.length, 1);

  // The returned value is a detached clone, and the path-keyed cache wins over
  // later file rewrites: mutating the clone or the file keeps loads stable.
  loaded.entries[0].status = "retired";
  writeFileSync(registryPath, JSON.stringify(packRegistryFixture("com.example.good@2.0.0")), "utf-8");
  const again = loadKnowledgeRegistryFromPath(registryPath);
  assert.equal(again.registry_version, "com.example.good@1.0.0");
  assert.equal(again.entries[0].status, "active");
});

test("loadKnowledgeRegistryFromPath rejects bad paths and invalid registries", () => {
  const dir = mkdtempSync(join(tmpdir(), "coach-pack-registry-"));
  assert.throws(
    () => loadKnowledgeRegistryFromPath(join(dir, "missing.json")),
    /no such file|ENOENT/,
  );

  const invalidJson = join(dir, "invalid.json");
  writeFileSync(invalidJson, "{ not json", "utf-8");
  assert.throws(() => loadKnowledgeRegistryFromPath(invalidJson), KnowledgeRegistryError);
  assert.throws(() => loadKnowledgeRegistryFromPath(invalidJson), /registry is invalid JSON/);

  const badSchema = join(dir, "bad-schema.json");
  const broken = packRegistryFixture("com.example.bad@1.0.0");
  broken.schema_version = "coach_knowledge_registry.v9";
  writeFileSync(badSchema, JSON.stringify(broken), "utf-8");
  assert.throws(() => loadKnowledgeRegistryFromPath(badSchema), /schema_version is invalid/);
});

test("source keys follow the Python contract: published_at optional, unknown keys rejected", () => {
  // 缺 published_at 的合法 source 必须过校验（与 _normalize_source_v2 对齐），
  // 归一化输出补回 published_at: null。
  const withoutPublishedAt = structuredClone(loadRawV4());
  if (!withoutPublishedAt.sources?.[0]) throw new Error("missing source template");
  for (const source of withoutPublishedAt.sources) {
    delete (source as Record<string, unknown>).published_at;
  }
  const validated = validateKnowledgeRegistry(withoutPublishedAt);
  assert.ok((validated.sources ?? []).length > 0);
  for (const source of validated.sources ?? []) assert.equal(source.published_at, null);

  // 未知键照旧拒绝（required ⊆ keys ⊆ required|{published_at}）。
  const unknownKey = structuredClone(loadRawV4());
  if (!unknownKey.sources?.[0]) throw new Error("missing source template");
  (unknownKey.sources[0] as Record<string, unknown>).publication_note = "extra key";
  assert.throws(() => validateKnowledgeRegistry(unknownKey), /source\[0\] fields are invalid/);

  const missingRequired = structuredClone(loadRawV4());
  if (!missingRequired.sources?.[0]) throw new Error("missing source template");
  delete (missingRequired.sources[0] as Record<string, unknown>).retrieved_at;
  assert.throws(() => validateKnowledgeRegistry(missingRequired), /source\[0\] fields are invalid/);
});

test("the shipped SDK template pack registry validates as-is (kb parity P1 repro)", () => {
  const template = JSON.parse(
    readFileSync(
      new URL("../../../sdk/knowledge-pack/template/knowledge/registry.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const validated = validateKnowledgeRegistry(template);
  assert.equal(validated.schema_version, "coach_knowledge_registry.v3");
  assert.equal(validated.registry_version, "com.example.my-kb@1.0.0");
  assert.ok((validated.sources ?? []).every((source) => source.published_at === null));
});
