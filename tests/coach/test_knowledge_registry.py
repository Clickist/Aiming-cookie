from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from kovaak_tracker.coach import knowledge_registry as registry


@pytest.fixture
def valid_registry() -> dict:
    return {
        "schema_version": "coach_knowledge_registry.v1",
        "registry_version": "2026-07-14.v1",
        "signal_aliases": {"reverse high": "reverse_ratio high"},
        "entries": [
            {
                "entry_id": "kinematics.reverse-ratio.definition",
                "entry_version": 1,
                "status": "active",
                "category": "metric_definition",
                "topics": ["stopping_corrections"],
                "signals": ["reverse_ratio high"],
                "metric_refs": ["metric:reverse_ratio"],
                "text": "reverse ratio 描述一次移动中反向运动相对总运动的比例。",
                "sources": [{
                    "source_ref": "product:metric:reverse-ratio",
                    "source_level": "product_contract",
                }],
                "max_claim_level": "deterministic_rule",
                "limitations": ["它不能单独证明身体或握持原因。"],
                "counterevidence": [],
                "supported_uses": ["definition", "mechanism"],
            },
            {
                "entry_id": "hypothesis.tension.release",
                "entry_version": 1,
                "status": "active",
                "category": "body_tension_hypothesis",
                "topics": ["body_tension"],
                "signals": ["reverse_ratio high"],
                "metric_refs": ["metric:reverse_ratio"],
                "text": "动作末段的力量释放方式可以作为单变量候选实验。",
                "sources": [{
                    "source_ref": "community:viscose:tension-budget",
                    "source_level": "personal_experience_unverified",
                }],
                "max_claim_level": "experimental",
                "limitations": ["没有 EMG、握力或其它身体传感器测量。"],
                "counterevidence": ["相同轨迹现象可能由多种动作策略产生。"],
                "supported_uses": ["candidate_hypothesis", "training_cue"],
            },
            {
                "entry_id": "retired.old",
                "entry_version": 1,
                "status": "retired",
                "category": "research",
                "topics": ["stopping_corrections"],
                "signals": [],
                "metric_refs": [],
                "text": "旧知识仅用于历史解析。",
                "sources": [{
                    "source_ref": "research:retired",
                    "source_level": "academic_peer_reviewed",
                }],
                "max_claim_level": "research_supported",
                "limitations": ["不进入默认检索。"],
                "counterevidence": [],
                "supported_uses": ["mechanism"],
            },
        ],
    }


def test_loads_packaged_registry_and_resolves_stable_refs():
    loaded = registry.load_registry(registry_version="2026-07-14.v1")
    assert loaded["schema_version"] == "coach_knowledge_registry.v1"
    assert loaded["entries"]
    first = loaded["entries"][0]
    assert registry.entry_ref(first) == f"knowledge:{first['entry_id']}@{first['entry_version']}"


def test_validator_accepts_contract_and_returns_detached_normalized_data(valid_registry):
    normalized = registry.validate_registry(valid_registry)
    assert normalized == valid_registry
    assert normalized is not valid_registry
    normalized["entries"][0]["text"] = "changed"
    assert valid_registry["entries"][0]["text"] != "changed"


@pytest.mark.parametrize(
    ("mutation", "message"),
    [
        (lambda data: data.update(schema_version="wrong"), "schema_version"),
        (lambda data: data.update(registry_version=""), "registry_version"),
        (lambda data: data["entries"].append(copy.deepcopy(data["entries"][0])), "duplicate entry version"),
        (lambda data: data["entries"][0].update(status="unknown"), "status"),
        (lambda data: data["entries"][0].update(limitations=[]), "limitations"),
        (lambda data: data["entries"][0].update(max_claim_level="measured"), "max_claim_level"),
        (lambda data: data["entries"][1].update(max_claim_level="community_consensus"), "experimental"),
        (lambda data: data["entries"][0]["sources"][0].update(source_level="community_consensus"), "community"),
        (lambda data: data["entries"][0].update(text="/Users/private/raw.csv"), "unsafe"),
        (lambda data: data["entries"][0].update(text="Bearer sk-secret-sentinel"), "unsafe"),
        (lambda data: data["entries"][0].update(raw_trace=[1, 2]), "fields"),
        (lambda data: data["signal_aliases"].update({"loop": "loop"}), "alias"),
    ],
)
def test_validator_fails_closed(valid_registry, mutation, message):
    mutation(valid_registry)
    with pytest.raises(registry.KnowledgeRegistryError, match=message):
        registry.validate_registry(valid_registry)


def test_validator_rejects_multiple_active_versions(valid_registry):
    newer = copy.deepcopy(valid_registry["entries"][0])
    newer["entry_version"] = 2
    valid_registry["entries"].append(newer)
    with pytest.raises(registry.KnowledgeRegistryError, match="multiple active"):
        registry.validate_registry(valid_registry)


def test_retrieval_is_bounded_stable_and_normalizes_alias(valid_registry):
    loaded = registry.validate_registry(valid_registry)
    results = registry.query_registry(
        loaded,
        topic="stopping_corrections",
        issue_signal="reverse high",
        metric_refs=["metric:reverse_ratio"],
        supported_use="definition",
    )
    assert [item["entry_id"] for item in results] == [
        "kinematics.reverse-ratio.definition",
        "hypothesis.tension.release",
    ]
    assert all(item["status"] == "active" for item in results)
    assert len(results) <= 3


def test_retrieval_requires_a_condition_and_never_falls_back_to_full_registry(valid_registry):
    loaded = registry.validate_registry(valid_registry)
    with pytest.raises(registry.KnowledgeRegistryError, match="query condition"):
        registry.query_registry(loaded)
    assert registry.query_registry(loaded, topic="unknown-topic") == []


def test_retrieval_limit_is_product_owned(valid_registry):
    loaded = registry.validate_registry(valid_registry)
    assert len(registry.query_registry(loaded, issue_signal="reverse_ratio high")) == 2
    with pytest.raises(TypeError):
        registry.query_registry(loaded, issue_signal="reverse_ratio high", limit=99)


def test_schema_accepts_the_valid_fixture_and_packaged_registry(valid_registry):
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v1.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v1.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    for value in (valid_registry, packaged):
        errors = sorted(validator.iter_errors(value), key=lambda error: list(error.path))
        assert errors == [], [error.message for error in errors[:5]]


@pytest.mark.parametrize(
    "mutation",
    [
        lambda data: data["entries"][0].update(status="unknown"),
        lambda data: data["entries"][0].update(limitations=[]),
        lambda data: data["entries"][0].update(unexpected="value"),
        lambda data: data["entries"][1].update(max_claim_level="community_consensus"),
    ],
)
def test_schema_rejects_invalid_registry_shapes(valid_registry, mutation):
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v1.json").read_text(encoding="utf-8"))
    mutation(valid_registry)

    assert list(Draft202012Validator(schema).iter_errors(valid_registry))


def test_schema_and_migration_assets_are_json_and_versioned():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v1.json").read_text(encoding="utf-8"))
    audit = json.loads((root / "migration-audit.v1.json").read_text(encoding="utf-8"))
    assert schema["$id"] == "coach_knowledge_registry.schema.v1"
    assert audit["schema_version"] == "coach_knowledge_migration_audit.v1"


def _load_audit() -> dict:
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    return json.loads((root / "migration-audit.v1.json").read_text(encoding="utf-8"))


def test_full_migration_audit_covers_every_legacy_asset_exactly_once():
    # v1 信号清单原由 knowledge.py 兼容 shim 提供（09-10 删除），此处直接
    # 从 v1 注册表推导，语义不变：每个 v1 信号在迁移审计里恰好出现一次。
    v1 = registry.load_registry(registry_version="2026-07-14.v1")
    v1_signals = {
        signal
        for entry in v1["entries"]
        if entry["status"] == "active"
        for signal in entry["signals"]
    }

    audit = _load_audit()
    rows = audit["sources"]
    actual = [(row["source_kind"], row["source_key"]) for row in rows]
    assert len(actual) == len(set(actual)) == 37 + 19 + 11
    expected = {
        *((row["source_kind"], row["source_key"]) for row in rows
          if row["source_kind"] == "python_agent_kb"),
        *(('python_signal_knowledge', signal) for signal in v1_signals),
        *(('typescript_seed', topic) for topic in {
            "movement_timing", "braking_linearity", "smoothness_sparc",
            "stopping_corrections", "submovements", "path_geometry",
            "speed_precision", "tracking_control", "practice_structure",
            "issue_training_cues", "settings_experiment",
        }),
    }
    assert set(actual) == expected


def test_migration_audit_actions_and_targets_are_valid():
    loaded = registry.load_registry(registry_version="2026-07-14.v1")
    entry_ids = {entry["entry_id"] for entry in loaded["entries"]}
    allowed_actions = {"migrate", "rewrite", "merge", "experimental_only", "reject"}
    for row in _load_audit()["sources"]:
        assert row["action"] in allowed_actions
        assert isinstance(row["reason"], str) and row["reason"].strip()
        targets = row["target_entry_ids"]
        if row["action"] == "reject":
            assert targets == []
        else:
            assert targets and set(targets) <= entry_ids


def test_full_registry_covers_all_flicking_and_tracking_signals():
    # 09-10 从 v1 迁到当前注册表：v6 收缩曾把 v1 覆盖丢掉（v11 赎回），
    # 此测试此后守护"分析器实际产出的信号在当前注册表必须有承接"。
    loaded = registry.load_registry()
    covered = {
        signal
        for entry in loaded["entries"]
        if entry["status"] == "active"
        for signal in entry["signals"]
    }
    tracking_signals = {
        "accuracy low", "loss count high", "off target long", "avg error high",
        "speed mismatch high", "accel mismatch high", "ptc high",
    }
    v11_redemption_signals = {
        "linearity high", "decel_frac high", "decel_frac low",
        "peak_position low", "peak_position high",
        "peak_speed below reference", "sensitivity high", "path_efficiency low",
    }
    assert tracking_signals <= covered
    assert v11_redemption_signals <= covered
    for signal in tracking_signals | v11_redemption_signals:
        assert registry.query_registry(loaded, issue_signal=signal), signal


def test_full_registry_contains_required_knowledge_domains():
    loaded = registry.load_registry(registry_version="2026-07-14.v1")
    categories = {entry["category"] for entry in loaded["entries"] if entry["status"] == "active"}
    assert {
        "metric_definition", "kinematic_mechanism", "diagnostic_scope", "research",
        "training_cue", "prescription_verification", "practice_structure",
        "body_tension_hypothesis", "settings_experiment", "limitation_counterevidence",
    } <= categories
    topics = {topic for entry in loaded["entries"] for topic in entry["topics"]}
    assert {
        "movement_timing", "braking_linearity", "smoothness_sparc",
        "stopping_corrections", "submovements", "path_geometry", "speed_precision",
        "tracking_control", "practice_structure", "issue_training_cues",
        "settings_experiment", "body_tension", "prescription_verification",
    } <= topics


def test_body_tension_and_settings_are_experimental_with_counterevidence():
    loaded = registry.load_registry(registry_version="2026-07-14.v1")
    entries = [
        entry for entry in loaded["entries"]
        if entry["category"] in {"body_tension_hypothesis", "settings_experiment"}
    ]
    assert entries
    for entry in entries:
        assert entry["max_claim_level"] == "experimental"
        assert entry["limitations"]
        assert entry["counterevidence"]


def test_registry_rewrites_old_absolute_threshold_and_fixed_setting_claims():
    wire = json.dumps(
        registry.load_registry(registry_version="2026-07-14.v1"),
        ensure_ascii=False,
    )
    for forbidden in (
        "指标健康区间", "主流健康", "降 sens 5-10%", "70-80 cm/360",
        "每天 10 分钟", "SPARC 是运动平滑度金标准",
    ):
        assert forbidden not in wire


def test_verification_entries_define_retest_and_insufficient_evidence_behavior():
    loaded = registry.load_registry(registry_version="2026-07-14.v1")
    entries = registry.query_registry(
        loaded,
        topic="prescription_verification",
        supported_use="verification",
    )
    assert entries
    text = " ".join(entry["text"] for entry in entries)
    assert "相同场景" in text
    assert "证据不足" in text


def test_legacy_signal_fetch_returns_versioned_registry_entries():
    from kovaak_tracker.coach.agent_tools import make_fetch_knowledge

    result = make_fetch_knowledge()("reverse high")
    assert result["signal"] == "reverse_ratio high"
    assert 1 <= len(result["entries"]) <= 3
    assert all(item["entry_ref"].startswith("knowledge:") for item in result["entries"])
    assert all(item["max_claim_level"] != "measured" for item in result["entries"])
    assert result["registry_version"] == "2026-10-07.v15"
    assert all(item["section_refs"] for item in result["entries"])
    assert all(item["claim_refs"] for item in result["entries"])
    assert all(
        len(item["section_refs"]) == len(item["claim_refs"])
        for item in result["entries"]
    )


def test_v4_is_active_while_v1_historical_registry_resolves_exactly():
    active = registry.load_registry()
    historical = registry.load_registry(registry_version="2026-07-14.v1")

    assert active["schema_version"] == "coach_knowledge_registry.v3"
    assert active["registry_version"] != historical["registry_version"]
    assert historical["schema_version"] == "coach_knowledge_registry.v1"
    assert len(historical["entries"]) == 43
    with pytest.raises(registry.KnowledgeRegistryError, match="unknown registry version"):
        registry.load_registry(registry_version="unknown.v99")


def test_historical_entry_resolution_never_guesses_across_registries():
    historical = registry.load_registry(registry_version="2026-07-14.v1")
    historical_ref = registry.entry_ref(historical["entries"][0])
    resolved = registry.resolve_entry(
        registry_version=historical["registry_version"],
        entry_reference=historical_ref,
    )

    assert resolved == historical["entries"][0]
    with pytest.raises(registry.KnowledgeRegistryError, match="unknown knowledge entry"):
        registry.resolve_entry(
            registry_version=registry.load_registry()["registry_version"],
            entry_reference=historical_ref,
        )


def test_v2_schema_registry_and_family_contract_fixture_are_complete():
    root = Path(__file__).resolve().parents[2]
    knowledge_root = root / "knowledge" / "coach"
    schema = json.loads((knowledge_root / "schema.v2.json").read_text(encoding="utf-8"))
    packaged = json.loads((knowledge_root / "registry.v2.json").read_text(encoding="utf-8"))
    fixture = json.loads(
        (root / "tests" / "fixtures" / "coach" / "knowledge" / "family-contracts.v2.json")
        .read_text(encoding="utf-8")
    )

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    assert registry.validate_registry(packaged) == registry.load_registry(
        registry_version="2026-07-22.v2"
    )
    assert fixture["schema_version"] == "coach_knowledge_family_contracts.v2"
    contracts = {item["family"]: item for item in fixture["families"]}
    assert set(contracts) == {
        "static_clicking",
        "dynamic_clicking",
        "predictable_tracking",
        "reactive_tracking",
        "control_tracking",
        "target_switching",
        "movement_aiming",
    }
    active_ids = {
        entry["entry_id"] for entry in packaged["entries"] if entry["status"] == "active"
    }
    for family, contract in contracts.items():
        assert contract["required_observations"], family
        assert contract["knowledge_entry_ids"], family
        assert set(contract["knowledge_entry_ids"]) <= active_ids


def test_v2_entries_are_complete_independent_coaching_records():
    loaded = registry.load_registry(registry_version="2026-07-28.v3")
    singular_sections = {
        "definition",
        "scope",
        "expected_direction",
        "cue",
        "matched_retest",
        "near_transfer_retest",
    }
    repeated_sections = {"mechanisms", "dose_guardrail", "stop_adjust_rule"}
    for entry in loaded["entries"]:
        if entry["status"] != "active":
            continue
        assert entry["family_scope"]
        assert entry["observation_refs"]
        assert entry["quality_prerequisites"]
        source_refs = set(entry["sources"])
        sections = []
        for name in singular_sections:
            section = entry[name]
            if section != "not_applicable":
                sections.append((name, section))
        for name in repeated_sections:
            value = entry[name]
            if value != "not_applicable":
                sections.extend((name, section) for section in value)
        for name, section in sections:
            assert section["section_ref"].startswith(f"{entry['entry_id']}.")
            assert registry.claim_ref(section) == f"claim:{section['section_ref']}"
            assert section["source_refs"]
            assert set(section["source_refs"]) <= source_refs
            assert section["text"], (entry["entry_id"], name)


def test_v2_research_claims_use_primary_sources_and_sources_cover_entry_families():
    loaded = registry.load_registry(registry_version="2026-07-28.v3")
    assert all(
        source["source_ref"] != "research.task10-assessment"
        for source in loaded["sources"]
    )
    assert all(
        source["author_or_org"] != "Aiming Cookie research assessment"
        for source in loaded["sources"]
        if source["source_level"] == "academic_peer_reviewed"
    )

    invalid = copy.deepcopy(loaded)
    source = next(
        item for item in invalid["sources"]
        if item["source_ref"] == "community.rawinput-tracking"
    )
    source["applicability"] = ["predictable_tracking"]
    with pytest.raises(registry.KnowledgeRegistryError, match="family scope"):
        registry.validate_registry(invalid)


def test_v2_migration_audit_disposes_every_v1_entry_once():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    v1 = json.loads((root / "registry.v1.json").read_text(encoding="utf-8"))
    v2 = json.loads((root / "registry.v2.json").read_text(encoding="utf-8"))
    audit = json.loads((root / "migration-audit.v2.json").read_text(encoding="utf-8"))
    rows = audit["entries"]

    assert audit["schema_version"] == "coach_knowledge_migration_audit.v2"
    assert len(rows) == len(v1["entries"]) == 43
    assert len({(row["v1_entry_id"], row["v1_entry_version"]) for row in rows}) == 43
    assert {row["action"] for row in rows} <= {
        "carry_forward", "rewrite", "split", "retire", "reject",
    }
    v2_ids = {entry["entry_id"] for entry in v2["entries"]}
    for row in rows:
        assert row["reason"].strip()
        if row["action"] in {"retire", "reject"}:
            assert row["target_entry_ids"] == []
        else:
            assert row["target_entry_ids"]
            assert set(row["target_entry_ids"]) <= v2_ids


def test_v2_movement_outcome_only_cannot_prescribe_or_imply_measured_facts():
    entries = registry.query_registry(
        registry.load_registry(registry_version="2026-07-28.v3"),
        topic="movement_aiming",
    )
    assert entries
    for entry in entries:
        for section_name in (
            "cue", "dose_guardrail", "matched_retest", "near_transfer_retest",
        ):
            assert entry[section_name] == "not_applicable"
        assert "severity" not in json.dumps(entry)
        assert "measured" not in {
            section["claim_level"]
            for section in (entry["definition"], entry["scope"], entry["expected_direction"])
        }


def test_v3_scenario_prescriptions_are_explicit_and_limited_to_reviewed_families():
    loaded = registry.load_registry(registry_version="2026-07-28.v3")

    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v2.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v3.json").read_text(encoding="utf-8"))
    assert list(Draft202012Validator(schema).iter_errors(packaged)) == []

    assert loaded["registry_version"] == "2026-07-28.v3"
    expected = {
        "static.flicking-terminal-control": "scenario:static.1wall_6targets_small@1",
        "dynamic.click-error-and-acquisition": "scenario:dynamic.pasu_small_reload@1",
        "dynamic.speed-matching-and-reading": "scenario:dynamic.pasu_small_reload@1",
        "tracking.predictable-speed-matching": "scenario:tracking.whj_smooth_strafe_sphere_easy@1",
        "switching.transition-and-arrival": "scenario:switching.beants_larger@1",
    }
    for entry in loaded["entries"]:
        prescription = entry["scenario_prescription"]
        if entry["entry_id"] in expected:
            assert prescription["scenario_profile_ref"] == expected[entry["entry_id"]]
            assert prescription["practice_condition"]
            assert prescription["review_after"] == "next comparable practice session"
            assert prescription["source_refs"]
            assert prescription["claim_level"] == "experimental"
        else:
            assert prescription == "not_applicable"


@pytest.mark.parametrize(
    ("mutation", "message"),
    [
        (lambda data: data["entries"][0].pop("scenario_prescription"), "scenario_prescription"),
        (lambda data: data["entries"][0]["scenario_prescription"].update(scenario_profile_ref="scenario:bad/ref"), "scenario_profile_ref"),
        (lambda data: data["entries"][0]["scenario_prescription"].update(source_refs=["unknown.source"]), "source_refs"),
        (lambda data: data["entries"][0]["scenario_prescription"].update(review_after="later"), "review_after"),
        (lambda data: data["entries"][0]["scenario_prescription"].update(claim_level="research_supported"), "ceiling"),
        (lambda data: data["sources"][0]["supports_sections"].remove("scenario_prescription"), "support"),
    ],
)
def test_v3_rejects_invalid_scenario_prescription_contract(mutation, message):
    invalid = copy.deepcopy(
        registry.load_registry(registry_version="2026-07-28.v3")
    )
    mutation(invalid)

    with pytest.raises(registry.KnowledgeRegistryError, match=message):
        registry.validate_registry(invalid)


@pytest.mark.parametrize("scenario_profile_ref", [
    "scenario:movement.unreviewed@99",
    "scenario:static.retired@1",
    "scenario:static.1wall_6targets_small@99",
    "scenario:tracking.whj_smooth_strafe_sphere_easy@1",
])
def test_current_registry_rejects_scenario_prescriptions_outside_active_scenario_profiles(
    scenario_profile_ref,
):
    """[2026-10-05] 活跃性校验只约束当前版本：WHJ 退役后其 ref 在当前
    v14 上必须被拒；v3-v13 历史版本的冻结语义见下一条测试。"""
    invalid = copy.deepcopy(registry.load_registry())
    invalid["entries"][0]["scenario_prescription"]["scenario_profile_ref"] = (
        scenario_profile_ref
    )

    with pytest.raises(registry.KnowledgeRegistryError, match="active scenario"):
        registry.validate_registry(invalid)


def test_historical_registries_keep_frozen_scenario_prescriptions_loadable():
    """[2026-10-05] 历史版本数据零改动：场景退役不追溯重校验历史注册表，
    v3-v13 当年有效的 WHJ 指向照常加载，其校验也不因今日退役而炸。"""
    frozen = copy.deepcopy(registry.load_registry(registry_version="2026-07-28.v3"))
    frozen["entries"][0]["scenario_prescription"]["scenario_profile_ref"] = (
        "scenario:movement.unreviewed@99"
    )
    registry.validate_registry(frozen)

    loaded = registry.load_registry(registry_version="2026-09-20.v13")
    tracking = next(
        entry for entry in loaded["entries"]
        if entry["entry_id"] == "tracking.predictable-speed-matching"
    )
    assert tracking["scenario_prescription"]["scenario_profile_ref"] == (
        "scenario:tracking.whj_smooth_strafe_sphere_easy@1"
    )


_RAWINPUT_V4_ENTRY_IDS = {
    "community.friction-and-surface",
    "community.task-specific-sensitivity",
    "community.linear-clicking-strategy",
    "community.flick-stopping-strategies",
    "community.adaptive-mouse-grip",
    "community.score-farming-context",
    "community.aim-trainer-transfer",
    "community.sensitivity-variation",
    "community.mouse-acceleration-context",
}


def test_v4_schema_python_and_article_sources_are_complete():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v4.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    validated = registry.load_registry(registry_version="2026-07-29.v4")
    assert validated == registry.validate_registry(packaged)
    assert validated["schema_version"] == "coach_knowledge_registry.v3"
    article_entries = {
        entry["entry_id"]: entry
        for entry in validated["entries"]
        if entry["entry_id"] in _RAWINPUT_V4_ENTRY_IDS
    }
    assert set(article_entries) == _RAWINPUT_V4_ENTRY_IDS
    article_sources = {
        source["author_or_org"]
        for source in validated["sources"]
        if source["source_ref"].startswith("community.rawinput.article.")
    }
    assert article_sources == {"immie", "Keeah", "MattyOW", "pinguefy / Viscose", "Viscose"}


def test_v5_adds_revisable_mouse_fit_and_input_latency_differential_intake():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v5.json").read_text(encoding="utf-8"))

    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry(registry_version="2026-08-06.v5")
    sources = {source["source_ref"]: source for source in loaded["sources"]}
    assert sources["research.mouse-shape-ergonomics"]["supports_sections"] == ["mechanisms"]
    assert sources["research.cursor-latency-tracking"]["supports_sections"] == ["mechanisms"]
    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    for entry_id in (
        "hypothesis.mouse-fit-differential-intake",
        "hypothesis.input-latency-differential-intake",
    ):
        entry = entries[entry_id]
        assert entry["supported_uses"] == [
            "explanation_only", "diagnosis_support", "candidate_experiment",
        ]
        assert "user_report_available" in entry["quality_prerequisites"]
        assert entry["alternative_explanations"]
        assert entry["counterevidence"]
        assert entry["cue"] != "not_applicable"
        assert entry["matched_retest"] != "not_applicable"
        assert entry["stop_adjust_rule"] != "not_applicable"
        assert "pain" in " ".join(
            section["text"] for section in entry["stop_adjust_rule"]
        ).lower()
        assert entry["definition"]["source_refs"] == ["product.problem-hypothesis-spec"]

    assert entries["hypothesis.input-latency-differential-intake"]["definition"][
        "text"
    ].startswith("Cursor or visual-feedback delay")


def test_v6_adds_reviewed_community_practice_without_changing_metric_contract():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v6.json").read_text(encoding="utf-8"))
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry(registry_version="2026-08-06.v6")
    assert loaded == registry.validate_registry(packaged)
    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    assert entries["community.aim-efficiency-framework"]["supported_uses"] == [
        "explanation_only",
    ]
    practice = entries["community.practice-intent-and-autopilot"]
    assert practice["supported_uses"] == ["explanation_only"]
    assert "warm-up" in practice["definition"]["text"]
    difficulty = entries["community.difficulty-refinement-and-stress-test"]
    assert "harder" in difficulty["definition"]["text"]
    tempo = entries["community.qiluno.distance-adaptive-click-tempo"]
    assert tempo["supported_uses"] == ["explanation_only"]
    assert "near targets" in tempo["definition"]["text"].lower()
    timing = entries["community.qiluno.confirmation-timing-schools"]
    timing_text = json.dumps(timing, ensure_ascii=False).lower()
    assert "settled" in timing_text and "deceleration" in timing_text
    assert "single universally correct" in timing_text
    reset = entries["community.qiluno.reset-as-continuity"]
    assert reset["supported_uses"] == ["explanation_only"]
    assert "user report" in " ".join(reset["forbidden_inferences"]).lower()
    for entry in (tempo, timing, reset):
        for field in (
            "cue", "dose_guardrail", "matched_retest", "near_transfer_retest",
            "stop_adjust_rule", "scenario_prescription",
        ):
            assert field not in entry
    tracking = entries["tracking.reactive-change-response"]
    assert "has not changed" in tracking["scope"]["text"]
    smoothness = entries["tracking.control-smoothness"]
    assert "continuous reading" in smoothness["mechanisms"][-1]["text"]
    sources = {source["source_ref"]: source for source in loaded["sources"]}
    static_source = sources["community.qiluno.bilibili.static-guide"]
    assert static_source["source_level"] == "coach_first_party"
    assert static_source["author_or_org"] == "天才烧酒琪露诺"
    assert static_source["published_at"] == "2024-03-10"
    assert "BV1Xt421L72J" in static_source["locator"]
    for entry_id in (
        "dynamic.speed-matching-and-reading",
        "tracking.predictable-speed-matching",
        "tracking.reactive-change-response",
        "tracking.control-smoothness",
    ):
        assert entries[entry_id]["entry_version"] == 2
    tension = entries["hypothesis.tension-management"]
    assert tension["entry_version"] == 3
    assert any("arm" in section["text"].lower() and "wrist" in section["text"].lower()
               for section in tension["mechanisms"])
    assert all("model" not in source["locator"].lower()
               for source in loaded["sources"] if source["source_ref"].startswith("community.viscose.youtube."))
    wire = json.dumps(loaded, ensure_ascii=False).lower()
    for forbidden in ("90%", "94%", "转化率97", "one war"):
        assert forbidden not in wire


def test_v6_remains_backward_compatible_with_v5():
    assert registry.load_registry(registry_version="2026-08-06.v5")["registry_version"] == "2026-08-06.v5"


@pytest.mark.parametrize(
    ("case", "expected_valid"),
    [
        ("257_sources", True),
        ("33_topics", True),
        ("unsafe_text", False),
        ("blank_text", False),
        ("501_char_list_text", False),
        ("invalid_alias", False),
    ],
)
def test_v4_json_schema_and_python_validator_boundary_parity(case, expected_valid):
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    candidate = json.loads((root / "registry.v4.json").read_text(encoding="utf-8"))

    if case == "257_sources":
        template = candidate["sources"][0]
        while len(candidate["sources"]) < 257:
            source = copy.deepcopy(template)
            source["source_ref"] = f"community.synthetic.source-{len(candidate['sources'])}"
            candidate["sources"].append(source)
    elif case == "33_topics":
        candidate["entries"][0]["topics"] = [f"topic.{index}" for index in range(33)]
    elif case == "unsafe_text":
        candidate["entries"][0]["definition"]["text"] = "api_key=supersecret"
    elif case == "blank_text":
        candidate["entries"][0]["definition"]["text"] = "   "
    elif case == "501_char_list_text":
        candidate["entries"][0]["alternative_explanations"][0] = "x" * 501
    else:
        candidate["signal_aliases"]["bad?alias"] = "canonical.signal"

    schema_valid = not list(Draft202012Validator(schema).iter_errors(candidate))
    try:
        registry.validate_registry(candidate)
    except registry.KnowledgeRegistryError:
        python_valid = False
    else:
        python_valid = True

    assert schema_valid is expected_valid
    assert python_valid is expected_valid


def test_v4_capabilities_are_ordered_and_gate_prescription_fields():
    loaded = registry.load_registry(registry_version="2026-07-29.v4")
    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}

    explanation = entries["community.score-farming-context"]
    assert explanation["supported_uses"] == ["explanation_only"]
    for name in (
        "cue", "dose_guardrail", "matched_retest", "near_transfer_retest",
        "stop_adjust_rule", "scenario_prescription",
    ):
        assert name not in explanation

    experiment = entries["community.friction-and-surface"]
    assert experiment["supported_uses"] == [
        "explanation_only", "diagnosis_support", "candidate_experiment",
    ]
    assert experiment["cue"] != "not_applicable"
    assert experiment["dose_guardrail"] != "not_applicable"
    assert experiment["matched_retest"] != "not_applicable"
    assert experiment["stop_adjust_rule"] != "not_applicable"
    assert "near_transfer_retest" not in experiment
    assert "scenario_prescription" not in experiment

    prescribed = entries["static.flicking-terminal-control"]
    assert prescribed["supported_uses"] == [
        "explanation_only", "diagnosis_support", "candidate_experiment",
        "scenario_prescription",
    ]
    assert prescribed["scenario_prescription"] != "not_applicable"
    assert prescribed["near_transfer_retest"] != "not_applicable"
    assert registry.validate_registry(loaded) == loaded


@pytest.mark.parametrize(
    "mutate",
    [
        lambda data: data["entries"][0].update(
            supported_uses=["candidate_experiment"],
        ),
        lambda data: next(
            entry for entry in data["entries"]
            if entry["entry_id"] == "community.score-farming-context"
        ).update(cue={
            "section_ref": "community.score-farming-context.cue",
            "claim_level": "community_practice",
            "source_refs": ["community.rawinput.article.scorefarm"],
            "text": "unexpected cue",
        }),
        lambda data: next(
            entry for entry in data["entries"]
            if entry["entry_id"] == "community.friction-and-surface"
        ).pop("matched_retest"),
        lambda data: next(
            entry for entry in data["entries"]
            if entry["entry_id"] == "static.flicking-terminal-control"
        ).update(supported_uses=[
            "explanation_only", "diagnosis_support", "candidate_experiment",
        ]),
    ],
)
def test_v4_rejects_capability_and_field_mismatches(mutate):
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    invalid = json.loads((root / "registry.v4.json").read_text(encoding="utf-8"))
    mutate(invalid)

    with pytest.raises(registry.KnowledgeRegistryError, match="capability|supported_uses|required|forbidden"):
        registry.validate_registry(invalid)


def test_v4_migration_audit_accounts_for_v3_and_nine_new_entries():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    v3 = json.loads((root / "registry.v3.json").read_text(encoding="utf-8"))
    v4 = json.loads((root / "registry.v4.json").read_text(encoding="utf-8"))
    audit = json.loads(
        (root / "migrations" / "2026-07-29-v3-to-v4-audit.json")
        .read_text(encoding="utf-8")
    )

    assert audit["schema_version"] == "coach_knowledge_migration_audit.v3"
    assert audit["source_registry_version"] == "2026-07-28.v3"
    assert audit["target_registry_version"] == "2026-07-29.v4"
    assert {
        row["source_entry_ref"] for row in audit["migrated_entries"]
    } == {
        registry.entry_ref(entry) for entry in v3["entries"]
    }
    migrated_ids = {entry["entry_id"] for entry in v3["entries"]}
    assert {
        row["target_entry_ref"] for row in audit["migrated_entries"]
    } == {
        f"knowledge:{entry_id}@2" for entry_id in migrated_ids
    }
    assert {
        registry.entry_ref(entry) for entry in v4["entries"]
        if entry["entry_id"] in migrated_ids
    } == {
        f"knowledge:{entry_id}@2" for entry_id in migrated_ids
    }
    assert not (
        {registry.entry_ref(entry) for entry in v3["entries"]}
        & {registry.entry_ref(entry) for entry in v4["entries"]}
    )
    assert {
        row["target_entry_ref"] for row in audit["new_entries"]
    } == {f"knowledge:{entry_id}@1" for entry_id in _RAWINPUT_V4_ENTRY_IDS}


_X76_WIKI_V8_NEW_ENTRY_IDS = {
    "community.bardpill-accuracy-anchored-progression",
    "community.speed-vs-evasive-switching",
    "community.reading-vs-execution-decomposition",
    "community.accuracy-multiplied-scoring",
    "community.edge-tracking-underaim",
    "community.overshoot-sensitivity-trigger",
    "community.vrt-response-floor",
    "community.target-angular-demand-math",
    "community.strafe-relative-speed-ladder",
}

_X76_WIKI_V8_RECALL_QUERIES = {
    "community.bardpill-accuracy-anchored-progression": {
        "issue_signal": "speed up accuracy down",
    },
    "community.speed-vs-evasive-switching": {
        "issue_signal": "switch transition slow",
    },
    "community.reading-vs-execution-decomposition": {
        "issue_signal": "post change error high",
    },
    "community.accuracy-multiplied-scoring": {
        "issue_signal": "score up acc down",
    },
    "community.edge-tracking-underaim": {
        "issue_signal": "tracking lag high",
    },
    "community.overshoot-sensitivity-trigger": {
        "metric_refs": ["metric:reverse_ratio"],
    },
    "community.vrt-response-floor": {
        "metric_refs": ["metric:reacquisition_time"],
    },
    "community.target-angular-demand-math": {
        "topic": "sensitivity",
    },
    "community.strafe-relative-speed-ladder": {
        "issue_signal": "movement telemetry unavailable",
    },
    "research.speed-precision.fitts": {
        "issue_signal": "throughput below reference",
    },
}

_V8_FOLD_IN_VERSIONS = {
    "hypothesis.tension-management": 4,
    "community.qiluno.confirmation-timing-schools": 2,
    "community.qiluno.reset-as-continuity": 2,
    "dynamic.speed-matching-and-reading": 3,
    "tracking.predictable-speed-matching": 3,
    "community.adaptive-mouse-grip": 2,
    "community.difficulty-refinement-and-stress-test": 2,
    "community.score-farming-context": 2,
    "community.aim-trainer-transfer": 2,
    "static.flicking-terminal-control": 3,
    "dynamic.click-error-and-acquisition": 3,
    "switching.transition-and-arrival": 3,
}


def test_v8_adds_x76_wiki_knowledge_with_schema_and_validator_agreement():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v8.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry(registry_version="2026-08-16.v8")
    assert loaded == registry.validate_registry(packaged)
    assert registry.load_registry()["registry_version"] == "2026-10-07.v15"
    assert registry.MAX_RESULTS == 8
    assert len(loaded["entries"]) == 37

    sources = {source["source_ref"]: source for source in loaded["sources"]}
    wiki = sources["community.x76-wiki"]
    assert wiki["source_level"] == "community_organization"
    assert wiki["retrieved_at"] == "2026-08-15"
    assert "https://x76.gg/wiki/" in wiki["locator"]
    assert (
        "88614b2c6627141c29c18f8c3239f4196b8bd1988b12660995812cf5613bc081"
        in wiki["locator"]
    )
    assert loaded["signal_aliases"]["score up acc down"] == "score up accuracy down"

    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    assert _X76_WIKI_V8_NEW_ENTRY_IDS <= set(entries)
    for entry_id in (
        "community.bardpill-accuracy-anchored-progression",
        "community.speed-vs-evasive-switching",
    ):
        assert entries[entry_id]["supported_uses"] == [
            "explanation_only", "diagnosis_support", "candidate_experiment",
            "scenario_prescription",
        ]
        assert entries[entry_id]["scenario_prescription"] != "not_applicable"
    for entry_id in (
        "community.edge-tracking-underaim",
        "community.vrt-response-floor",
        "community.target-angular-demand-math",
        "community.strafe-relative-speed-ladder",
    ):
        entry = entries[entry_id]
        assert entry["supported_uses"] == ["explanation_only"]
        for name in (
            "cue", "dose_guardrail", "matched_retest", "near_transfer_retest",
            "stop_adjust_rule", "scenario_prescription",
        ):
            assert name not in entry

    # community_organization source ceiling: wiki-cited sections stay at
    # community_practice or below.
    for entry in loaded["entries"]:
        section_values = [entry["definition"], entry["scope"], entry["expected_direction"]]
        section_values.extend(entry["mechanisms"])
        for section_value in section_values:
            if "community.x76-wiki" in section_value["source_refs"]:
                assert section_value["claim_level"] in {
                    "community_practice", "experimental",
                }


def test_v8_x76_entries_are_retrievable_by_signal_metric_or_topic():
    loaded = registry.load_registry(registry_version="2026-08-16.v8")
    for entry_id, query in _X76_WIKI_V8_RECALL_QUERIES.items():
        results = registry.query_registry(loaded, **query)
        assert entry_id in [item["entry_id"] for item in results], (entry_id, query)


_V8_CONSISTENCY_FIX_VERSIONS = {
    "tracking.control-smoothness": 3,
    "tracking.reactive-change-response": 3,
    "switching.selection-observable-only": 3,
}


def test_v8_consistency_fixes_from_the_2026_08_16_audit():
    loaded = registry.load_registry(registry_version="2026-08-16.v8")
    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    for entry_id, version in _V8_CONSISTENCY_FIX_VERSIONS.items():
        assert entries[entry_id]["entry_version"] == version, entry_id

    wire = json.dumps(loaded, ensure_ascii=False)
    # M4: the static settle token matches the pipeline's real static key
    assert "metric:settle_time_ms" not in wire
    static = entries["static.flicking-terminal-control"]
    assert "metric:settle_duration_ms" in static["metric_refs"]
    # M5: path geometry is documented as indirect context
    assert "indirect" in static["definition"]["text"].lower()
    # M1: input-native retrieval stays explanation-only for control smoothness
    control = entries["tracking.control-smoothness"]
    assert "explanation layer only" in control["scope"]["text"]
    assert "explanation-only" in " ".join(control["limitations"]).lower()
    # M3: the stop rule relies on matched retest only
    tension_stop = entries["hypothesis.tension-management"]["stop_adjust_rule"][0]["text"]
    assert "matched-retest" in tension_stop and "near-transfer" not in tension_stop
    # M7: dead or drifted tokens are gone or renamed
    assert "metric:click_pacing" not in wire
    assert "metric:post_change_stability" not in wire
    assert "metric:target_state_outcome" not in wire
    assert "metric:target_switching.selection_error_ratio" in wire
    assert "metric:dynamic_clicking.target_state_accuracy" in wire

    # M2: alias canonicals never dangle (v1->v2 contraction left one behind)
    active_signals = {
        signal
        for entry in loaded["entries"] if entry["status"] == "active"
        for signal in entry["signals"]
    }
    assert set(loaded["signal_aliases"].values()) <= active_signals
    fitts = entries["research.speed-precision.fitts"]
    assert fitts["supported_uses"] == ["explanation_only", "diagnosis_support"]
    assert fitts["expected_direction"]["text"] == "comparison_only"


def test_v8_fold_ins_bump_entry_versions_and_cite_the_wiki_source():
    loaded = registry.load_registry(registry_version="2026-08-16.v8")
    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    for entry_id, version in _V8_FOLD_IN_VERSIONS.items():
        entry = entries[entry_id]
        assert entry["entry_version"] == version, entry_id
        assert "community.x76-wiki" in entry["sources"], entry_id
        assert any(
            ".x76-" in section["section_ref"] for section in entry["mechanisms"]
        ), entry_id


def test_v8_remains_backward_compatible_with_v7():
    previous = registry.load_registry(registry_version="2026-08-15.v7")
    assert previous["registry_version"] == "2026-08-15.v7"
    assert len(previous["entries"]) == 27


def test_v9_fixes_the_reversed_cm360_direction_wording():
    loaded = registry.load_registry(registry_version="2026-08-20.v9")
    assert loaded["registry_version"] == "2026-08-20.v9"
    assert len(loaded["entries"]) == 37

    by_id = {entry["entry_id"]: entry for entry in loaded["entries"]}

    overshoot = by_id["community.overshoot-sensitivity-trigger"]
    assert "one recorded higher cm/360" in overshoot["cue"]["text"]
    force = next(
        section
        for section in overshoot["mechanisms"]
        if section["section_ref"].endswith("force-calibration")
    )
    assert "raising cm/360 (lowering sensitivity)" in force["text"]

    reset = by_id["community.qiluno.reset-as-continuity"]
    fold_in = next(
        section
        for section in reset["mechanisms"]
        if section["section_ref"].endswith("x76-reset-conditions")
    )
    assert "higher cm/360 spends more pad per turn" in fold_in["text"]

    task_specific = by_id["community.task-specific-sensitivity"]
    assert (
        "a larger value means lower and a smaller value means higher sensitivity"
        in task_specific["definition"]["text"]
    )


def test_v9_remains_backward_compatible_with_v8():
    previous = registry.load_registry(registry_version="2026-08-16.v8")
    assert previous["registry_version"] == "2026-08-16.v8"
    assert len(previous["entries"]) == 37


_V10_NEW_ENTRY_IDS = {
    "ergonomics.desk-monitor-selfcheck",
    "ergonomics.compensatory-strain-and-hand-pain",
    "ergonomics.rehab-to-specific-ramp",
    "community.arm-first-sensitivity-fitting",
    "community.joint-role-division-and-isolation",
    "practice.subcategory-daily-rotation",
    "practice.benchmark-diagnose-then-isolate",
    "practice.smoothness-sweep",
}


def test_v10_coach_capability_entries_stay_loadable_with_explicit_version():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v10.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry(registry_version="2026-09-09.v10")
    assert loaded == registry.validate_registry(packaged)
    assert loaded["registry_version"] == "2026-09-09.v10"
    assert len(loaded["entries"]) == 45
    assert len(loaded["sources"]) == 75

    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    assert _V10_NEW_ENTRY_IDS <= set(entries)
    for entry_id in _V10_NEW_ENTRY_IDS:
        entry = entries[entry_id]
        assert entry["supported_uses"] == [
            "explanation_only", "diagnosis_support", "candidate_experiment",
        ]
        for name in ("cue", "dose_guardrail", "matched_retest", "stop_adjust_rule"):
            assert name in entry, (entry_id, name)
        for name in ("near_transfer_retest", "scenario_prescription"):
            assert name not in entry, (entry_id, name)

    # Body-related content stays an experimental candidate hypothesis: every
    # section is community_practice at most, and no entry claims AC data can
    # observe desk setup, posture, compensation, or recovery progress.
    body_ids = {
        "ergonomics.desk-monitor-selfcheck",
        "ergonomics.compensatory-strain-and-hand-pain",
        "ergonomics.rehab-to-specific-ramp",
    }
    for entry_id in body_ids:
        entry = entries[entry_id]
        section_values = [entry["definition"], entry["scope"], entry["expected_direction"]]
        section_values.extend(entry["mechanisms"])
        section_values.extend([entry["cue"]])
        section_values.extend(entry["dose_guardrail"])
        section_values.extend(entry["stop_adjust_rule"])
        assert all(
            section_value["claim_level"] in {"community_practice", "experimental"}
            for section_value in section_values
        ), entry_id

    # The medical red line is present in every body entry's stop rule and the
    # entries state they relay a coach's process rather than medical advice.
    for entry_id in body_ids:
        stop_text = " ".join(
            section["text"] for section in entries[entry_id]["stop_adjust_rule"]
        )
        assert "numbness" in stop_text and ("doctor" in stop_text or "medical" in stop_text)
        assert "not medical advice" in stop_text

    # tension-management keeps its boundary while folding in the reinforce pack.
    tension = entries["hypothesis.tension-management"]
    assert tension["entry_version"] == 5
    new_mechanism_refs = {
        section["section_ref"] for section in tension["mechanisms"]
    }
    assert {
        "hypothesis.tension-management.mechanism.subjective-scale",
        "hypothesis.tension-management.mechanism.two-force-model",
        "hypothesis.tension-management.mechanism.tension-creep",
        "hypothesis.tension-management.mechanism.rigidity-elastic-cycle",
    } <= new_mechanism_refs
    assert "matched-retest" in tension["stop_adjust_rule"][0]["text"]
    assert "near-transfer" not in tension["stop_adjust_rule"][0]["text"]


def test_v10_remains_backward_compatible_with_v9():
    previous = registry.load_registry(registry_version="2026-08-20.v9")
    assert previous["registry_version"] == "2026-08-20.v9"
    assert len(previous["entries"]) == 37

    current = registry.load_registry(registry_version="2026-09-09.v10")
    previous_by_id = {
        entry["entry_id"]: entry for entry in previous["entries"]
        if entry["entry_id"] != "hypothesis.tension-management"
    }
    current_by_id = {entry["entry_id"]: entry for entry in current["entries"]}
    for entry_id, entry in previous_by_id.items():
        assert current_by_id[entry_id] == entry, entry_id


_V11_NEW_ENTRY_IDS = {
    "community.continuous-braking-cue",
    "community.peak-position-two-phase",
    "community.wide-wall-speed-progression",
    "community.predictable-path-control",
    "hypothesis.directional-bias-external-causes",
    "static.path-directness",
}


def test_v11_gap_redemption_entries_are_preserved_as_history():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v11.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry(registry_version="2026-09-10.v11")
    assert loaded == registry.validate_registry(packaged)
    assert loaded["registry_version"] == "2026-09-10.v11"
    assert len(loaded["entries"]) == 51
    assert len(loaded["sources"]) == 92

    entries = {entry["entry_id"]: entry for entry in loaded["entries"]}
    assert _V11_NEW_ENTRY_IDS <= set(entries)
    for entry_id in _V11_NEW_ENTRY_IDS:
        entry = entries[entry_id]
        assert entry["entry_version"] == 1
        assert entry["supported_uses"] == [
            "explanation_only", "diagnosis_support", "candidate_experiment",
        ]
        for name in ("cue", "dose_guardrail", "matched_retest", "stop_adjust_rule"):
            assert name in entry, (entry_id, name)
        for name in ("near_transfer_retest", "scenario_prescription"):
            assert name not in entry, (entry_id, name)

    # Each gap signal is carried by exactly the planned entry.
    signal_owner = {
        "linearity high": "community.continuous-braking-cue",
        "decel_frac high": "community.continuous-braking-cue",
        "decel_frac low": "community.continuous-braking-cue",
        "peak_position low": "community.peak-position-two-phase",
        "peak_position high": "community.peak-position-two-phase",
        "peak_speed below reference": "community.wide-wall-speed-progression",
        "accuracy low": "community.predictable-path-control",
        "avg error high": "hypothesis.directional-bias-external-causes",
        "path_efficiency low": "static.path-directness",
    }
    for signal, entry_id in signal_owner.items():
        assert signal in entries[entry_id]["signals"], (signal, entry_id)

    # The linearity entry carries both decel signals and their metric.
    braking = entries["community.continuous-braking-cue"]
    assert braking["signals"] == ["linearity high", "decel_frac high", "decel_frac low"]
    assert set(braking["metric_refs"]) == {"metric:linearity", "metric:decel_frac"}

    # Community paraphrase stays at or below community_practice everywhere it
    # is cited, including inside the six new entries.
    for entry_id in _V11_NEW_ENTRY_IDS:
        entry = entries[entry_id]
        section_values = [entry["definition"], entry["scope"], entry["expected_direction"]]
        section_values.extend(entry["mechanisms"])
        section_values.extend([entry["cue"], entry["matched_retest"]])
        section_values.extend(entry["dose_guardrail"])
        section_values.extend(entry["stop_adjust_rule"])
        for section_value in section_values:
            if "community.x76-wiki" in section_value["source_refs"]:
                assert section_value["claim_level"] in {"community_practice", "experimental"}

    # Revived academic sections stay research_supported, never higher.
    peak = entries["community.peak-position-two-phase"]
    time_structure = next(
        section for section in peak["mechanisms"]
        if section["section_ref"] == "community.peak-position-two-phase.mechanism.time-structure"
    )
    assert time_structure["claim_level"] == "research_supported"
    assert set(time_structure["source_refs"]) == {
        "research.woodworth-1899", "research.becker-2020-aiming-kinematics",
    }

    # Wiring upgrades: tension @6 carries ptc high, overshoot @2 sensitivity high.
    tension = entries["hypothesis.tension-management"]
    assert tension["entry_version"] == 6
    assert tension["signals"] == ["tension hypothesis", "ptc high"]
    assert "metric:ptc" in tension["metric_refs"]
    overshoot = entries["community.overshoot-sensitivity-trigger"]
    assert overshoot["entry_version"] == 2
    assert overshoot["signals"] == [
        "persistent overshoot reported", "sensitivity high",
    ]

    # v10 sources keep their backfilled Bilibili publish dates.
    sources = {source["source_ref"]: source for source in loaded["sources"]}
    assert sources["community.keli.qianlima.rushia-analysis"]["published_at"] == "2026-09-07"
    assert sources["community.mattyow.bilibili.scucchi-smoothness"]["published_at"] == "2024-01-26"
    assert sources["community.xen2.bilibili.control-tracking"]["published_at"] == "2025-10-10"
    for source_ref in (
        "community.keli.bilibili.desk-height-logic",
        "community.xen2.bilibili.tension-advanced",
        "community.keli.qianlima.extreme-postures",
    ):
        assert sources[source_ref]["published_at"], source_ref

    # v10 stays loadable as history after v11 is packaged.
    assert registry.load_registry(
        registry_version="2026-09-09.v10"
    )["registry_version"] == "2026-09-09.v10"


_V12_PRESCRIPTION_COUNT = 60


def test_v12_corpus_prescriptions_are_the_default_registry():
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    schema = json.loads((root / "schema.v3.json").read_text(encoding="utf-8"))
    packaged = json.loads((root / "registry.v15.json").read_text(encoding="utf-8"))

    Draft202012Validator.check_schema(schema)
    errors = sorted(
        Draft202012Validator(schema).iter_errors(packaged),
        key=lambda error: list(error.path),
    )
    assert errors == [], [error.message for error in errors[:5]]
    loaded = registry.load_registry()
    assert loaded == registry.validate_registry(packaged)
    assert loaded["registry_version"] == "2026-10-07.v15"
    assert loaded["schema_version"] == "coach_knowledge_registry.v3"
    assert len(loaded["entries"]) == 118
    assert len(loaded["sources"]) == 135

    # v13 keeps the 111 v12 entries untouched (append-only discipline).
    v12 = registry.load_registry(registry_version="2026-09-12.v12")
    v13 = registry.load_registry(registry_version="2026-09-20.v13")
    assert v13["entries"][: len(v12["entries"])] == v12["entries"]

    # v14 is the knowledge-audit remediation: same entry set, text-only
    # definition/scope/cue amendments on exactly the audited entries
    # (migrations/2026-10-04-v13-to-v14-audit.json); everything else,
    # including signal_aliases, is carried over byte-identically.
    audit = json.loads(
        (Path(__file__).resolve().parents[2] / "knowledge" / "coach" / "migrations" / "2026-10-04-v13-to-v14-audit.json").read_text(encoding="utf-8")
    )
    amended = set(audit["amended_entry_ids"])
    v14_loaded = registry.load_registry(registry_version="2026-10-04.v14")
    by_id = {entry["entry_id"]: entry for entry in v14_loaded["entries"]}
    assert set(by_id) == {entry["entry_id"] for entry in v13["entries"]}
    assert loaded["signal_aliases"] == v13["signal_aliases"]
    for old in v13["entries"]:
        new = by_id[old["entry_id"]]
        if old["entry_id"] == "tracking.predictable-speed-matching":
            # [2026-10-05] WHJ 判型锚点退役：处方场景指向按既有三档语义降级——
            # 移出"本机可开"（结构化 scenario_prescription 与它锚定的
            # near_transfer_retest 随能力档退役），处方知识主体（cue、dose、
            # matched_retest、stop_adjust_rule 与全部正文）逐字节保留。
            for key, value in old.items():
                if key in {
                    "supported_uses", "scenario_prescription", "near_transfer_retest",
                }:
                    continue
                assert new[key] == value, (old["entry_id"], key)
            assert new["supported_uses"] == [
                "explanation_only", "diagnosis_support", "candidate_experiment",
            ]
            assert "scenario_prescription" not in new
            assert "near_transfer_retest" not in new
        elif old["entry_id"] in amended:
            for key, value in old.items():
                if key in ("definition", "scope", "cue"):
                    continue
                assert new[key] == value, (old["entry_id"], key)
        else:
            assert new == old, old["entry_id"]

    prescriptions = [
        entry for entry in loaded["entries"]
        if entry["entry_id"].startswith("prescription.")
    ]
    assert len(prescriptions) == _V12_PRESCRIPTION_COUNT
    ids = [entry["entry_id"] for entry in prescriptions]
    assert len(set(ids)) == _V12_PRESCRIPTION_COUNT
    assert ids == sorted(ids)

    for entry in prescriptions:
        assert entry["status"] == "active"
        assert entry["entry_version"] == 1
        assert entry["category"] == "training_cue"
        assert entry["topics"]
        assert entry["family_scope"]
        assert entry["supported_uses"] == [
            "explanation_only", "diagnosis_support", "candidate_experiment",
        ]
        # Provenance: the source is one of the corpus Bilibili sources,
        # and the mechanism section carries title + quote.
        source_refs = entry["sources"]
        assert len(source_refs) == 1
        assert entry["mechanisms"]
        provenance = entry["mechanisms"][0]["text"]
        assert "出处：" in provenance and "原文引用：" in provenance
        # confidence is stated honestly in limitations
        assert any("置信度" in item for item in entry["limitations"])
        # scenario availability is always stated in scope
        assert "场景可用性：" in entry["scope"]["text"]

    # The overflick pair (P030) resolves local + official + unresolved together.
    overflick = next(
        entry for entry in prescriptions
        if entry["entry_id"] == "prescription.p030.static-clicking-terminal-control"
    )
    scope = overflick["scope"]["text"]
    assert "本机可开：" in scope
    assert "官方库：" in scope
    assert "未解析：" in scope and "转写存疑，未对应到官方场景" in scope

    # query_registry keeps the deterministic annotation surface at v11: the
    # prescription namespace is Coach-facing content, not an explanation anchor.
    for signal, metric_refs, refs in (
        (
            "reverse_ratio high",
            ["metric:reverse_ratio"],
            [
                "knowledge:static.flicking-terminal-control@3",
                "knowledge:community.overshoot-sensitivity-trigger@2",
                "knowledge:tracking.control-smoothness@3",
            ],
        ),
        (
            "post change error high",
            ["metric:post_change_error"],
            [
                "knowledge:community.reading-vs-execution-decomposition@1",
                "knowledge:dynamic.speed-matching-and-reading@3",
            ],
        ),
    ):
        selected = registry.query_registry(
            registry.load_registry(), issue_signal=signal, metric_refs=metric_refs,
        )
        assert [registry.entry_ref(entry) for entry in selected] == refs
        assert not any(
            entry["entry_id"].startswith("prescription.") for entry in selected
        )

    # v11 stays loadable as history after v12 is packaged.
    assert registry.load_registry(
        registry_version="2026-09-10.v11"
    )["registry_version"] == "2026-09-10.v11"


def test_v15_adds_reading_scope_subaxis_and_carries_v14_over():
    """v15 = Tile Frenzy 停稳错配审计施工单 #1：可选 reading_scope 图语义子轴。

    白名单语义（缺席=不限读图）；打标 8 条停稳类 + metronome 节拍条目
    （migrations/2026-10-07-v14-to-v15-audit.json）。entry_version 全部不动
    ——诊断引用面钉着 knowledge:static.flicking-terminal-control@3。
    """
    root = Path(__file__).resolve().parents[2] / "knowledge" / "coach"
    audit = json.loads(
        (root / "migrations" / "2026-10-07-v14-to-v15-audit.json").read_text(encoding="utf-8")
    )
    amended = set(audit["amended_entry_ids"])
    loaded = registry.load_registry()
    v14 = registry.load_registry(registry_version="2026-10-04.v14")

    assert loaded["registry_version"] == "2026-10-07.v15"
    assert len(loaded["entries"]) == len(v14["entries"]) == 118
    assert len(loaded["sources"]) == len(v14["sources"]) == 135

    # Audited set 之外逐字节承自 v14（含 v14 当日已冻结的 Pokey Bowl/标注修订）。
    v14_by_id = {entry["entry_id"]: entry for entry in v14["entries"]}
    by_id = {entry["entry_id"]: entry for entry in loaded["entries"]}
    for entry_id, old in v14_by_id.items():
        if entry_id == "community.accuracy-multiplied-scoring":
            entry = by_id[entry_id]
            assert "base score calculated by the scenario rules" in entry["definition"]["text"]
            assert "ScorePerKill" in entry["scope"]["text"]
            assert entry == {
                **old,
                "definition": {**old["definition"], "text": entry["definition"]["text"]},
                "scope": {**old["scope"], "text": entry["scope"]["text"]},
            }
        elif entry_id not in amended:
            assert by_id[entry_id] == old, entry_id

    # Amended entries: 只新增 reading_scope + scope 文本声明，其余字段与
    # entry_version 逐字节保留。
    for entry_id in amended:
        old = v14_by_id[entry_id]
        new = by_id[entry_id]
        assert new["entry_version"] == old["entry_version"], entry_id
        for key, value in old.items():
            if key == "scope":
                continue
            assert new[key] == value, (entry_id, key)
        assert new["reading_scope"] == audit["reading_scope_assignment"][entry_id], entry_id
        assert new["scope"]["text"].startswith(old["scope"]["text"]), entry_id

    # 仲裁锚点：停稳派 cue 只在精瞄读图出场；节拍配速法带速度吞吐优先。
    assert by_id["community.continuous-braking-cue"]["reading_scope"] == ["precision_terminal"]
    metronome = by_id["community.aimwiki.metronome-pacing-method"]
    assert metronome["reading_scope"] == ["speed_throughput", "precision_terminal"]
    assert "速度吞吐型读图优先教案" in metronome["scope"]["text"]

    # 张力自查条目经评估不打标：不是收尾确认教学法，速度吞吐图上仍要可用。
    tension_id = "community.aimwiki.tension-screen-signs-and-drills"
    assert "reading_scope" not in by_id[tension_id]
    assert audit["evaluated_not_amended_entry_ids"] == [tension_id]

    # 校验器拒绝词汇表之外的 reading_scope 值（与 TS validateEntryV3 同口径）。
    malformed = json.loads((root / "registry.v14.json").read_text(encoding="utf-8"))
    target = next(
        entry for entry in malformed["entries"]
        if entry["entry_id"] == "static.flicking-terminal-control"
    )
    target["reading_scope"] = ["throughput_only"]
    with pytest.raises(registry.KnowledgeRegistryError, match="reading_scope is invalid"):
        registry.validate_registry(malformed)

    # v14 stays loadable as history after v15 is packaged.
    assert registry.load_registry(
        registry_version="2026-10-04.v14"
    )["registry_version"] == "2026-10-04.v14"
