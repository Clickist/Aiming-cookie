"""Versioned quality profiles and local evidence shared by telemetry consumers."""

from __future__ import annotations

import copy
import math
import re
from collections.abc import Mapping, Sequence


VISUAL_SIGNAL_SCHEMA_VERSION = "visual_signal_artifact.v1"
VISUAL_QUALITY_PROFILE_SCHEMA_VERSION = "visual_quality_profile.v2"

# Published Coach vocabulary for historical video evidence, read by the vocabulary exporter.
LEGACY_VISUAL_LIMITATIONS = (
    "crosshair_not_observed",
    "frame_pts_outside_canonical_window",
    "missing_frame_pts",
    "multiple_targets_visible",
    "no_target_visible",
    "non_gameplay_scene",
    "non_monotonic_frame_pts",
    "occlusion_reentry_not_observed",
    "outcome_association_inferred",
    "single_target_csrt_tracking_lost",
    "single_target_csrt_unavailable",
    "target_crossing_ambiguous",
    "target_local_match_ambiguous",
    "target_localization_not_observed",
    "target_observation_gap",
    "target_occlusion",
    "temporal_target_set_ambiguous",
    "temporal_tracker_fill_used",
    "temporal_tracker_gap_rejected",
    "temporal_tracker_unavailable",
    "visual_event_budget_exceeded",
    "visual_frame_boundary_gap",
    "visual_frame_boundary_unverifiable",
    "visual_frame_gap",
)

_VERSION_RE = re.compile(r"^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*\.v[1-9][0-9]*$")
_REF_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._@+-]{0,239}$")
_RUNTIME_SELECTOR_FIELDS = (
    "schema_version",
    "scenario_hash",
    "resolution",
    "canonical_video_mapping_version",
    "fov",
)
_REQUIRED_RUNTIME_SELECTOR_FIELDS = (
    "scenario_hash",
    "resolution",
    "canonical_video_mapping_version",
)
_THRESHOLD_FIELDS = {
    "center_error_median_px",
    "center_error_p95_px",
    "radius_or_hitbox_error_px",
    "false_positive_rate",
    "identity_switch_rate",
    "occlusion_reentry_accuracy",
    "minimum_coverage",
}
_MINIMUM_QUALITY_FIELDS = {"occlusion_reentry_accuracy", "minimum_coverage"}
_METRIC_FAMILIES = {"dynamic_clicking", "tracking", "switching"}


class VisualPreprocessingUnavailable(ValueError):
    """A reviewed visual profile is unavailable for this frozen Run."""

    def __init__(self, code: str) -> None:
        self.code = _bounded_text("visual preprocessing code", code)
        super().__init__(self.code)


def _bounded_text(field: str, value: object) -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 240
        or any(ord(char) < 32 for char in value)
        or "://" in value
        or re.search(r"(?:[A-Za-z]:[\\/]|^[/\\]|\\\\)", value)
    ):
        raise ValueError(f"{field} must be safe bounded text")
    return value


def _stable_ref(field: str, value: object) -> str:
    if not isinstance(value, str) or not _REF_RE.fullmatch(value):
        raise ValueError(f"{field} must be a stable ref")
    return value


def _finite(field: str, value: object, *, minimum: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field} must be a finite number")
    number = float(value)
    if not math.isfinite(number) or (minimum is not None and number < minimum):
        raise ValueError(f"{field} must be a finite number")
    return number


def _ratio(field: str, value: object) -> float:
    number = _finite(field, value)
    if not 0 <= number <= 1:
        raise ValueError(f"{field} must be between zero and one")
    return number


def _validate_runtime_selector(value: object, field: str) -> dict:
    if not isinstance(value, Mapping) or set(value) != set(_RUNTIME_SELECTOR_FIELDS):
        raise ValueError(f"{field} fields are invalid")
    if value["schema_version"] != "visual_runtime_selector.v1":
        raise ValueError(f"{field}.schema_version is invalid")
    resolution = value["resolution"]
    if (
        not isinstance(resolution, Sequence)
        or isinstance(resolution, (str, bytes))
        or len(resolution) != 2
        or any(isinstance(item, bool) or not isinstance(item, int) or item <= 0 for item in resolution)
    ):
        raise ValueError(f"{field}.resolution is invalid")
    mapping_version = _bounded_text(
        f"{field}.canonical_video_mapping_version",
        value["canonical_video_mapping_version"],
    )
    if not _VERSION_RE.fullmatch(mapping_version):
        raise ValueError(f"{field}.canonical_video_mapping_version is not versioned")
    raw_fov = value["fov"]
    selector = {
        "schema_version": "visual_runtime_selector.v1",
        "scenario_hash": _bounded_text(f"{field}.scenario_hash", value["scenario_hash"]),
        "resolution": [int(resolution[0]), int(resolution[1])],
        "canonical_video_mapping_version": mapping_version,
        "fov": None if raw_fov is None else _finite(f"{field}.fov", raw_fov, minimum=1.0),
    }
    return selector


def _validate_calibration_context(value: object) -> dict:
    expected = {
        "detector_config_ref",
        "hud_mask_version",
        "annotated_map_or_background_labels",
        "annotated_target_appearance_labels",
    }
    if not isinstance(value, Mapping) or set(value) != expected:
        raise ValueError("calibration_context fields are invalid")
    hud_mask_version = value["hud_mask_version"]
    if hud_mask_version is not None:
        hud_mask_version = _bounded_text("hud_mask_version", hud_mask_version)
        if not _VERSION_RE.fullmatch(hud_mask_version):
            raise ValueError("hud_mask_version is not versioned")
    normalized_labels: dict[str, list[str]] = {}
    for field in (
        "annotated_map_or_background_labels",
        "annotated_target_appearance_labels",
    ):
        raw_labels = value[field]
        if (
            not isinstance(raw_labels, Sequence)
            or isinstance(raw_labels, (str, bytes))
            or not 1 <= len(raw_labels) <= 16
        ):
            raise ValueError(f"{field} must be a bounded non-empty list")
        labels = [_bounded_text(field, label) for label in raw_labels]
        if len(set(labels)) != len(labels):
            raise ValueError(f"{field} labels are duplicated")
        normalized_labels[field] = labels
    return {
        "detector_config_ref": _stable_ref(
            "detector_config_ref", value["detector_config_ref"]
        ),
        "hud_mask_version": hud_mask_version,
        **normalized_labels,
    }


def build_visual_quality_profile_v2(
    *,
    producer_id: str,
    producer_version: str,
    annotation_set_ref: str,
    annotation_protocol_version: str,
    coordinate_space: str,
    calibration_context: Mapping[str, object],
    validated_selectors: Sequence[Mapping[str, object]],
    required_selector_keys_by_metric_family: Mapping[str, Sequence[str]],
    required_quality_fields_by_metric_family: Mapping[str, Sequence[str]],
    compatibility_predicate_version: str,
    acceptance_thresholds: Mapping[str, object],
    validation_results: Mapping[str, object],
    validated_metric_families: Sequence[str],
    status: str,
    limitations: Sequence[str],
) -> dict:
    """Build one immutable, auditable visual-quality profile."""
    producer_id = _bounded_text("producer_id", producer_id)
    producer_version = _bounded_text("producer_version", producer_version)
    annotation_set_ref = _stable_ref("annotation_set_ref", annotation_set_ref)
    annotation_protocol_version = _bounded_text(
        "annotation_protocol_version", annotation_protocol_version
    )
    compatibility_predicate_version = _bounded_text(
        "compatibility_predicate_version", compatibility_predicate_version
    )
    for field, version in (
        ("producer_version", producer_version),
        ("annotation_protocol_version", annotation_protocol_version),
        ("compatibility_predicate_version", compatibility_predicate_version),
    ):
        if not _VERSION_RE.fullmatch(version):
            raise ValueError(f"{field} is not versioned")
    coordinate_space = _bounded_text("coordinate_space", coordinate_space)
    normalized_calibration_context = _validate_calibration_context(calibration_context)
    if not isinstance(validated_selectors, Sequence) or not 1 <= len(validated_selectors) <= 16:
        raise ValueError("validated_selectors must be a bounded non-empty list")
    selectors = [
        _validate_runtime_selector(selector, f"validated_selectors[{index}]")
        for index, selector in enumerate(validated_selectors)
    ]
    if not isinstance(acceptance_thresholds, Mapping) or set(acceptance_thresholds) != _THRESHOLD_FIELDS:
        raise ValueError("acceptance_thresholds fields are invalid")
    thresholds = {
        key: _finite(f"acceptance_thresholds.{key}", acceptance_thresholds[key], minimum=0.0)
        for key in sorted(_THRESHOLD_FIELDS)
    }
    for key in (
        "false_positive_rate",
        "identity_switch_rate",
        "occlusion_reentry_accuracy",
        "minimum_coverage",
    ):
        _ratio(f"acceptance_thresholds.{key}", thresholds[key])
    if not isinstance(validation_results, Mapping) or set(validation_results) != _THRESHOLD_FIELDS:
        raise ValueError("validation_results fields are invalid")
    results = {
        key: (
            None
            if validation_results[key] is None
            else _finite(
                f"validation_results.{key}", validation_results[key], minimum=0.0
            )
        )
        for key in sorted(_THRESHOLD_FIELDS)
    }
    for key in (
        "false_positive_rate",
        "identity_switch_rate",
        "occlusion_reentry_accuracy",
        "minimum_coverage",
    ):
        if results[key] is not None:
            _ratio(f"validation_results.{key}", results[key])
    families = [_bounded_text("validated_metric_family", item) for item in validated_metric_families]
    if not families or len(families) > len(_METRIC_FAMILIES) or len(set(families)) != len(families):
        raise ValueError("validated_metric_families are invalid")
    if set(families) - _METRIC_FAMILIES:
        raise ValueError("validated_metric_families contain an unknown family")
    if (
        not isinstance(required_selector_keys_by_metric_family, Mapping)
        or set(required_selector_keys_by_metric_family) != set(families)
    ):
        raise ValueError("required selector keys must cover each metric family")
    required_keys: dict[str, list[str]] = {}
    selectable_fields = set(_RUNTIME_SELECTOR_FIELDS) - {"schema_version"}
    for family in families:
        raw_keys = required_selector_keys_by_metric_family[family]
        if (
            not isinstance(raw_keys, Sequence)
            or isinstance(raw_keys, (str, bytes))
            or len(set(raw_keys)) != len(raw_keys)
            or not set(_REQUIRED_RUNTIME_SELECTOR_FIELDS) <= set(raw_keys)
            or set(raw_keys) - selectable_fields
        ):
            raise ValueError(f"required selector keys for {family} are invalid")
        keys = [field for field in _RUNTIME_SELECTOR_FIELDS if field in raw_keys]
        if "fov" in keys and any(selector["fov"] is None for selector in selectors):
            raise ValueError(f"validated selector fov is required for {family}")
        required_keys[family] = keys
    if (
        not isinstance(required_quality_fields_by_metric_family, Mapping)
        or set(required_quality_fields_by_metric_family) != set(families)
    ):
        raise ValueError("required quality fields must cover each metric family")
    required_quality_fields: dict[str, list[str]] = {}
    quality_status_by_family: dict[str, str] = {}
    for family in families:
        raw_fields = required_quality_fields_by_metric_family[family]
        if (
            not isinstance(raw_fields, Sequence)
            or isinstance(raw_fields, (str, bytes))
            or not raw_fields
            or len(set(raw_fields)) != len(raw_fields)
            or "minimum_coverage" not in raw_fields
            or set(raw_fields) - _THRESHOLD_FIELDS
        ):
            raise ValueError(f"required quality fields for {family} are invalid")
        fields = [field for field in sorted(_THRESHOLD_FIELDS) if field in raw_fields]
        required_quality_fields[family] = fields
        failed = [
            field
            for field in fields
            if results[field] is None
            or (
                results[field] < thresholds[field]
                if field in _MINIMUM_QUALITY_FIELDS
                else results[field] > thresholds[field]
            )
        ]
        coverage = results["minimum_coverage"]
        quality_status_by_family[family] = (
            "accepted"
            if not failed
            else "limited"
            if coverage is not None and coverage > 0
            else "rejected"
        )
    derived_status = (
        "accepted"
        if all(value == "accepted" for value in quality_status_by_family.values())
        else "limited"
        if any(value != "rejected" for value in quality_status_by_family.values())
        else "rejected"
    )
    if status not in {"accepted", "limited", "rejected"}:
        raise ValueError("visual quality profile status is invalid")
    if status != derived_status:
        raise ValueError("visual quality profile status disagrees with validation results")
    limitation_list = [_bounded_text("limitation", item) for item in limitations]
    if len(limitation_list) > 16 or len(set(limitation_list)) != len(limitation_list):
        raise ValueError("limitations are invalid")
    return {
        "schema_version": VISUAL_QUALITY_PROFILE_SCHEMA_VERSION,
        "profile_ref": f"visual-quality:{producer_id}@{producer_version}",
        "producer_id": producer_id,
        "producer_version": producer_version,
        "annotation_set_ref": annotation_set_ref,
        "annotation_protocol_version": annotation_protocol_version,
        "coordinate_space": coordinate_space,
        "calibration_context": normalized_calibration_context,
        "validated_selectors": selectors,
        "required_selector_keys_by_metric_family": required_keys,
        "required_quality_fields_by_metric_family": required_quality_fields,
        "quality_status_by_metric_family": quality_status_by_family,
        "compatibility_predicate_version": compatibility_predicate_version,
        "acceptance_thresholds": thresholds,
        "validation_results": results,
        "validated_metric_families": families,
        "status": status,
        "limitations": limitation_list,
    }


def extend_analysis_evidence_with_visual_signals_v1(
    artifact: Mapping[str, object],
    visual_result: Mapping[str, object],
) -> dict:
    """Append validated visual bundles to the generic local evidence artifact."""
    from .analysis_evidence import validate_analysis_evidence_artifact_v1

    validated = validate_analysis_evidence_artifact_v1(artifact)
    if visual_result.get("schema_version") != VISUAL_SIGNAL_SCHEMA_VERSION:
        raise ValueError("visual signal artifact version is unsupported")
    if visual_result.get("analysis_ref") != validated["analysis_ref"]:
        raise ValueError("visual signal artifact is bound to another analysis")
    if visual_result.get("canonical_time_window") != validated["canonical_time_window"]:
        raise ValueError("visual signal artifact is bound to another canonical window")
    projected = copy.deepcopy(validated)
    projected["signal_bundles"].append(copy.deepcopy(visual_result["signal_bundle"]))
    projected["event_bundles"].append(copy.deepcopy(visual_result["event_bundle"]))
    projected["sample_sets"].extend(copy.deepcopy(visual_result["sample_sets"]))
    for limitation in visual_result.get("limitations") or []:
        if limitation not in projected["limitations"]:
            projected["limitations"].append(limitation)
    return validate_analysis_evidence_artifact_v1(projected)
