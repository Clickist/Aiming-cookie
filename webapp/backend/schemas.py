from __future__ import annotations

from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class ErrorV1(BaseModel):
    """Wire Error v1 envelope (sessions.error after read-time coerce)."""

    schema_version: Literal["error.v1"]
    category: Literal[
        "input_validation",
        "local_cv_runtime",
        "llm_provider",
        "network_cloud",
        "storage_disk",
        "internal_unknown",
    ]
    code: str
    message: str
    retryable: bool
    trace_id: Optional[str] = None


class AnalyzeResponse(BaseModel):
    session_id: int


class CalibrationValues(BaseModel):
    """Path-free calibration inputs; Stats values are selected by the worker."""

    cm_per_360: Optional[float] = None
    fov: Optional[float] = None


class AnalyzePathsRequest(BaseModel):
    video_path: str
    csv_path: str
    cm_per_360: Optional[float] = None
    fov: Optional[float] = None
    profile_default: Optional[CalibrationValues] = None
    manual_override: Optional[CalibrationValues] = None


class KovaaKAnalysisRequest(BaseModel):
    """Create an Analysis from a persisted local Run."""

    allow_parallel: bool = False
    # [fix 2026-10-04] 场景类型修正后的显式重跑：跳过 done 复用门产出新分析。
    force: bool = False
    video_path: Optional[str] = None
    cm_per_360: Optional[float] = None
    fov: Optional[float] = None
    profile_default: Optional[CalibrationValues] = None
    manual_override: Optional[CalibrationValues] = None
    # [2026-10-04] Coach 判断制第二段：Coach 对本局的显式场景家族判断
    #（四家族白名单，后端校验）；classification_basis 是 Coach 给出的
    # 人读依据（可选，随 resolution 固化）。
    aim_family: Optional[str] = None
    classification_basis: Optional[str] = None


class StorageSessionItem(BaseModel):
    session_id: int
    status: str
    created_at: str
    workspace_bytes: int


class StorageCategoryTotals(BaseModel):
    analysis_artifacts_bytes: int = 0
    run_video_bytes: int = 0
    run_raw_bytes: int = 0
    incomplete_recovery_bytes: int = 0
    # runs/orphans/ 的隔离产物：不属于任何 run，也不能从"未完成采集"列表
    # 删除，所以单列一类，避免分类数字与明细/删除入口对不上。
    orphan_quarantine_bytes: int = 0


class StorageResponse(BaseModel):
    total_bytes: int
    categories: StorageCategoryTotals
    sessions: list[StorageSessionItem]


class AnalysisCleanupSettingsUpdate(BaseModel):
    """[ac P0-5 2026-10-11] 分析产物总量上限清理设置（PUT 请求体）。"""

    enabled: bool
    limit_bytes: int


class AnalysisCleanupSettingsResponse(BaseModel):
    """分析产物总量上限清理设置 + 最近一次自动清理留痕（GET/PUT 响应）。

    last_run 为 analysis_cleanup_run.v1 快照（removed 明细含 session_id/orphan/
    bytes）；null = 从未触发。current_bytes 不在本响应（前端与 /api/storage 同
    页读取 analysis_artifacts_bytes，不做重复全量扫描）。
    """

    schema_version: Literal["analysis_cleanup_settings.v1"]
    enabled: bool
    limit_bytes: int
    last_run: Optional[dict] = None


class RunEvidenceRemovalResponse(BaseModel):
    run_ref: str
    evidence_kind: Literal["video", "raw"]
    artifact_ref: Optional[str] = None
    availability: Literal["unavailable"]
    removal_state: Literal[
        "completed", "pending_cleanup", "already_unavailable"
    ]
    reclaimed_bytes: int
    affected_modes: list[
        Literal["input_native", "multimodal", "video_fallback"]
    ]


class KovaaKRunDeleteResponse(BaseModel):
    deleted_run_id: int
    reclaimed_bytes: int


class TraceQualityOut(BaseModel):
    state: str
    availability: str
    alignment_status: Optional[str] = None
    coverage: Optional[float] = None


class VisualReplayOut(BaseModel):
    kind: Literal["seekable_mp4", "native_only", "unavailable"]
    available: bool
    seekable: bool
    endpoint: Optional[str] = None
    artifact_ref: Optional[str] = None
    reason: Optional[str] = None


class DiagnosisLocatorOut(BaseModel):
    analysis_ref: str
    section: Literal["diagnosis"]


class EvidenceReferenceOut(BaseModel):
    id: str
    source: str
    artifact_id: Optional[str] = None
    challenge_time_range_ms: Optional[list[float]] = None
    alignment_status: str
    availability: str
    local_only: bool
    metric_keys: list[str] = Field(default_factory=list)


class AnalysisHistoryDetailOut(BaseModel):
    analysis_ref: str
    run_ref: Optional[str] = None
    scenario: Optional[str] = None
    presentation_label: Optional[str] = None
    training_at: Optional[str] = None
    analysis_completed_at: Optional[str] = None
    input_mode: str
    source_availability: dict[str, str] = Field(default_factory=dict)
    trace_quality: TraceQualityOut
    visual_replay: VisualReplayOut
    diagnosis_locator: DiagnosisLocatorOut
    evidence_refs: list[EvidenceReferenceOut] = Field(default_factory=list)


class SessionStatus(BaseModel):
    """GET /sessions/{id} — result is AnalysisResult v1 dict (validated at queue layer)."""

    id: int
    status: str
    result: Optional[dict] = None
    error: Optional[ErrorV1] = None
    llm_cost_cny: Optional[float] = None
    created_at: str
    attempts: int
    max_attempts: int
    worker_id: Optional[str] = None
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    analysis_type: str = "flicking"
    input_mode: str = "video_fallback"
    kovaak_run_id: Optional[int] = None
    presentation_label: Optional[str] = None
    training_at: Optional[str] = None
    analysis_completed_at: Optional[str] = None
    task_phase: Optional[str] = None
    history: Optional[AnalysisHistoryDetailOut] = None


class SessionListItem(BaseModel):
    id: int
    analysis_ref: str
    run_ref: Optional[str] = None
    status: str
    created_at: str
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    attempts: int
    max_attempts: int
    llm_cost_cny: Optional[float] = None
    summary_label: Optional[str] = None
    analysis_type: str = "flicking"
    input_mode: str = "video_fallback"
    kovaak_run_id: Optional[int] = None
    scenario: Optional[str] = None
    presentation_label: Optional[str] = None
    training_at: Optional[str] = None
    analysis_completed_at: Optional[str] = None
    source_availability: dict[str, str] = Field(default_factory=dict)
    trace_quality: TraceQualityOut


class SessionListResponse(BaseModel):
    sessions: list[SessionListItem]


class ProductStateResponse(BaseModel):
    schema_version: Literal["product_state.v1"]
    availability: Literal["available", "unavailable"]
    onboarding_completed: Optional[bool] = None
    onboarding_completion_kind: Optional[Literal["connected", "legacy"]] = None
    has_pending_runs: Optional[bool] = None
    has_runs: Optional[bool] = None
    has_analyses: Optional[bool] = None
    error: Optional[dict] = None


class OnboardingStateRequest(BaseModel):
    completed: bool = True
    completion_kind: Literal["connected", "legacy"]


class CaptureRunAttachment(BaseModel):
    run_ref: str
    raw_attached: bool
    video_attached: bool


class CaptureStatusResponse(BaseModel):
    schema_version: Literal["capture_status.v1"]
    availability: Literal["available", "unavailable"]
    platform_supported: Optional[bool] = None
    raw_input_permission: Literal["granted", "denied", "not_determined"]
    capture_enabled: Optional[bool] = None
    kovaak_process_present: Optional[bool] = None
    replay_buffer_active: Optional[bool] = None
    runtime_health: Literal["healthy", "degraded", "unavailable"]
    finalization_state: str
    pause_state: Literal["clear", "fail_closed", "unknown"]
    pause_fail_closed: bool
    runs: list[CaptureRunAttachment] = Field(default_factory=list)
    error: Optional[dict] = None
    # 遥测整理（run cut）服务摘要，additive 可选字段；null = 服务未初始化或
    # 读取失败。只含聚合计数，不含 session 等敏感明细（脱敏口径同
    # telemetry_capture_service._persist_diagnostics 的「会话名不入诊断」）。
    telemetry_capture: Optional[dict] = None


class TaskFailure(BaseModel):
    domain: Literal[
        "source_file", "alignment", "kinematics", "video",
        "provider", "coach", "network",
    ]
    code: str
    message: str
    retryable: bool


class TaskPartialOutcome(BaseModel):
    status: Literal["partial"]
    native_preserved: bool
    visual_status: str
    reason_code: str


class TaskAttempt(BaseModel):
    attempt_ref: str
    attempt_number: int
    state: Literal["importing", "queued", "running", "done", "failed", "retrying"]
    state_label: str
    phase: Optional[str] = None
    failure: Optional[TaskFailure] = None
    partial_outcome: Optional[TaskPartialOutcome] = None
    retryable: bool = False
    can_delete: bool
    created_at: Optional[str] = None
    started_at: Optional[str] = None
    finished_at: Optional[str] = None


class TaskDetailResponse(BaseModel):
    schema_version: Literal["task_detail.v1"]
    availability: Literal["available", "unavailable"]
    task_ref: Optional[str] = None
    analysis_ref: Optional[str] = None
    state: Optional[str] = None
    state_label: Optional[str] = None
    phase: Optional[str] = None
    phase_label: Optional[str] = None
    input_mode: Optional[str] = None
    analysis_type: Optional[str] = None
    run_ref: Optional[str] = None
    presentation_label: Optional[str] = None
    training_at: Optional[str] = None
    analysis_completed_at: Optional[str] = None
    failure: Optional[TaskFailure] = None
    partial_outcome: Optional[TaskPartialOutcome] = None
    retryable: Optional[bool] = None
    can_delete: Optional[bool] = None
    created_at: Optional[str] = None
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    attempt_number: Optional[int] = None
    attempt_history: list[TaskAttempt] = Field(default_factory=list)
    error: Optional[dict] = None


class TaskListResponse(BaseModel):
    schema_version: Literal["task_list.v1"]
    availability: Literal["available", "unavailable"]
    tasks: list[TaskDetailResponse] = Field(default_factory=list)
    error: Optional[dict] = None


class KovaaKRunListItem(BaseModel):
    id: int
    run_ref: str
    source_key: Optional[str] = None
    # 对局时间：从 source_key 文件名词干解析（本地时间转 UTC）；无法解析为
    # None（调用方回退 created_at=批次发现时间，仅作兜底）。
    training_at: Optional[str] = None
    scenario: Optional[str] = None
    # 单局 Challenge 分数（KovaaK Stats summary 块 Score）；缺失/不可解析为 None。
    score: Optional[float] = None
    source_availability: dict[str, str] = Field(default_factory=dict)
    trace_quality: TraceQualityOut
    trace_state: str = "none"
    trace_error: Optional[str] = None
    # 增量字段：视频失败码（受控枚举、无路径），设置页最近采集事件消费。
    video_error: Optional[str] = None
    video_artifact_ref: Optional[str] = None
    # 增量字段：attached 产物的当前 size 与文件名（无路径；不可得为 None）。
    # 设置页「数据与存储」清理行内联展示大小/文件名，前端不渲染 None。
    video_size_bytes: Optional[int] = None
    video_name: Optional[str] = None
    raw_size_bytes: Optional[int] = None
    raw_name: Optional[str] = None
    finalization_state: str = "discovered"
    finalization_error: Optional[str] = None
    readiness_state: Literal[
        "pending_analysis", "analyzed", "incomplete_evidence"
    ] = "incomplete_evidence"
    analysis_count: int = 0
    supported_input_modes: list[
        Literal[
            "telemetry_multimodal", "input_native", "multimodal", "video_fallback"
        ]
    ] = Field(default_factory=list)
    evidence_availability: dict[str, str] = Field(default_factory=dict)
    alignment: dict = Field(default_factory=dict)
    video_quality: dict = Field(default_factory=dict)
    limitations: list[str] = Field(default_factory=list)
    stats_calibration: Optional[dict[str, float]] = None
    created_at: str
    updated_at: str


class KovaaKRunItem(KovaaKRunListItem):
    stats_source_ref: Optional[str] = None
    performance_source_ref: Optional[str] = None
    trace_artifact_ref: Optional[str] = None
    stats_summary: Optional[dict] = None
    performance_summary: Optional[dict] = None


class KovaaKRunListResponse(BaseModel):
    runs: list[KovaaKRunListItem]


class HistoryTrendResponse(BaseModel):
    comparable: bool
    reason: Optional[str] = None
    classification: Optional[Literal["deterministic"]] = None
    metric_key: Optional[str] = None
    unit: Optional[str] = None
    metric_version: Optional[str] = None
    current: Optional[float] = None
    baseline: Optional[float] = None
    delta: Optional[float] = None
    percent_change: Optional[float] = None
    current_session_id: Optional[int] = None
    baseline_session_id: Optional[int] = None


class BenchmarkRecordCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: str
    provider_license_note: str
    catalog_version: str
    scenario_id: str
    metric_key: str
    unit: str
    value: float
    observed_at: str
    availability: Literal["available", "stale", "unavailable"] = "available"


class BenchmarkRecordOut(BenchmarkRecordCreate):
    id: int
    created_at: str


class BenchmarkRecordListResponse(BaseModel):
    records: list[BenchmarkRecordOut]


class KovaaKBenchmarkSyncRequest(BaseModel):
    schema_version: Literal["kovaak_benchmark_sync_request.v1"]
    steam_id: str = Field(repr=False)
    identity_consent: bool

    @field_validator("steam_id")
    @classmethod
    def _steam_id(cls, value: str) -> str:
        from .kovaak_benchmark_provider import normalize_numeric_steam_input

        return normalize_numeric_steam_input(value)

    @field_validator("identity_consent")
    @classmethod
    def _identity_consent(cls, value: bool) -> bool:
        if not value:
            raise ValueError("identity consent is required for each sync")
        return value


class KovaaKBenchmarkSyncResponse(BaseModel):
    schema_version: Literal["kovaak_benchmark_sync_result.v1"]
    imported_score_count: int
    difficulty_counts: dict[Literal["easier", "medium"], int]
    observed_at: str


class KovaaKConnectionSaveRequest(BaseModel):
    steam_profile: str = Field(repr=False)
    identity_consent: bool

    @field_validator("steam_profile")
    @classmethod
    def _steam_profile(cls, value: str) -> str:
        from .kovaak_benchmark_provider import normalize_steam_profile_input

        return normalize_steam_profile_input(value)

    @field_validator("identity_consent")
    @classmethod
    def _identity_consent(cls, value: bool) -> bool:
        if not value:
            raise ValueError("identity consent is required to save a KovaaK connection")
        return value


class KovaaKConnectionStatusResponse(BaseModel):
    connected: bool


class KovaaKConnectionDeleteResponse(BaseModel):
    deleted: bool


class KovaaKLocalDirectoriesUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    stats_dir: str
    performance_dir: str


class KovaaKLocalDirectoryStatus(BaseModel):
    path: Optional[str] = None
    source: Literal["environment", "confirmed", "automatic", "unavailable"]
    matching_file_count: int
    matching_files: Literal["found", "no_matching_files"]


KovaaKWatcherStatus = Literal["no_candidates", "not_exporting", "ingesting"]


class KovaaKLocalDirectoriesResponse(BaseModel):
    schema_version: Literal["kovaak_local_directories.v1"]
    stats: KovaaKLocalDirectoryStatus
    performance: KovaaKLocalDirectoryStatus
    activation: Literal["not_requested", "activated", "runtime_unavailable", "failed"]
    # 桌面 watcher 健康的粗粒度投影；null/缺省表示当前无法判定（如 runtime 不可用）。
    watcher_status: Optional[KovaaKWatcherStatus] = None


class KovaaKScenarioListResponse(BaseModel):
    schema_version: Literal["kovaak_scenarios.v1"] = "kovaak_scenarios.v1"
    availability: Literal["available", "unavailable"]
    scenarios: list[str] = []


class KovaaKScoreStage(BaseModel):
    stage: Literal["easier", "medium"]
    completed: int
    required: int
    rank: int
    rank_name: str


class KovaaKScoreItem(BaseModel):
    stage: Literal["easier", "medium"]
    name: str
    category: str
    subcategory: str
    score: float
    item_rank: int
    item_rank_name: str
    completed: bool


class KovaaKScoresResponse(BaseModel):
    schema_version: Literal["kovaak_scores.v1"]
    availability: Literal["available", "unavailable"]
    observed_at: Optional[str] = None
    stages: list[KovaaKScoreStage] = Field(default_factory=list)
    items: list[KovaaKScoreItem] = Field(default_factory=list)


class DeleteSessionResponse(BaseModel):
    deleted: bool
    id: int
    files_removed: list[str]
    cleanup_failed: list[str]


class TimelineEvent(BaseModel):
    frame: Optional[int] = None
    time_s: Optional[float] = None
    relative_ms: Optional[float] = None
    type: str   # "kill" | "miss" | "peak" | "corrective"
    label: str
    source: Optional[str] = None


class Timeline(BaseModel):
    fps: Optional[int] = None
    duration_frames: Optional[int] = None
    events: list[TimelineEvent] = []


class CalibrationProfileUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["calibration_profile_update.v1"]
    cm_per_360: Optional[float] = Field(default=None, gt=0, le=1000)
    fov: Optional[float] = Field(default=None, gt=0, le=180)


class CalibrationValuesOut(BaseModel):
    cm_per_360: Optional[float] = None
    fov: Optional[float] = None


class CalibrationProfileOut(BaseModel):
    schema_version: Literal["calibration_profile.v1"]
    configured: bool
    values: CalibrationValuesOut
    dpi: Optional[float] = None
    sensitivity: Optional[float] = None
    adoption_priority: list[
        Literal["stats", "manual_override", "profile_default", "undetermined"]
    ]
    updated_at: Optional[str] = None
    deletion_state: Optional[Literal["completed", "already_absent"]] = None


class IncompleteCaptureImpactOut(BaseModel):
    code: Literal["incomplete_recovery_only"]
    message: str


class IncompleteCaptureItemOut(BaseModel):
    schema_version: Literal["incomplete_capture_item.v1"]
    item_ref: str
    run_ref: str
    size_bytes: int
    reason: Literal["interrupted_finalization", "unclassified_capture_artifact"]
    removable: bool
    impact: IncompleteCaptureImpactOut
    created_at: str


class IncompleteCaptureListResponse(BaseModel):
    schema_version: Literal["incomplete_capture_list.v1"] = "incomplete_capture_list.v1"
    total_bytes: int
    items: list[IncompleteCaptureItemOut]


class IncompleteCaptureRemovalResponse(BaseModel):
    schema_version: Literal["incomplete_capture_removal.v1"]
    item_ref: str
    removal_state: Literal["completed", "pending_cleanup", "already_unavailable"]
    reclaimed_bytes: int
    impact: IncompleteCaptureImpactOut


class StorageRevealRequest(BaseModel):
    """打开文件位置请求：前端只发条目 id/kind，绝不携带或回显本地路径。"""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["run_video", "run_raw", "incomplete_capture"]
    run_id: Optional[int] = None
    item_ref: Optional[str] = None


class StorageRevealResponse(BaseModel):
    revealed: bool = True
    kind: Literal["run_video", "run_raw", "incomplete_capture"]


class TrainingPlanItemCreateRequest(BaseModel):
    plan_version: Optional[int] = None
    item_payload: dict[str, object]


class TrainingPlanExecutionCreateRequest(BaseModel):
    scenario_ref: str
    run_refs: list[str]
    planned_dose: dict[str, object]
    completed_dose: dict[str, object]
    completion_status: Literal["completed", "partial", "skipped"]
    user_feedback: str


class TrainingPlanRetestCreateRequest(BaseModel):
    kind: Literal["matched", "near_transfer"]
    expected_metric_ref: str
    expected_direction: Literal[
        "lower_better",
        "higher_better",
        "target_band",
        "descriptive_only",
        "comparison_only",
    ]
    analysis_refs: list[str]
    comparability: Literal["comparable", "not_comparable", "unavailable"]
    result: str
    limitations: list[str]


class EvidenceSegmentPlayback(BaseModel):
    schema_version: Literal["evidence_segment_playback.v1"]
    availability: Literal["available", "unavailable"]
    video_route: Optional[str] = None
    relative_start_ms: Optional[int] = None
    relative_end_ms: Optional[int] = None
    limitations: list[str] = Field(default_factory=list)


class ManagedVideoUnavailableResponse(BaseModel):
    schema_version: Literal["managed_video_unavailable.v1"]
    availability: Literal["unavailable"]
    reason: Literal[
        "input_native_has_no_visual_replay",
        "run_owned_video_unavailable",
        "managed_video_unavailable",
    ]


class FrontendEvidenceSegment(BaseModel):
    segment_id: str
    analysis_ref: str
    analyzer_ref: Optional[str] = None
    segment_kind: Optional[str] = None
    start_ms: Optional[int] = None
    end_ms: Optional[int] = None
    focus_start_ms: Optional[int] = None
    focus_end_ms: Optional[int] = None
    title_key: Optional[str] = None
    rank_reason: Optional[str] = None
    issue_refs: list[str] = Field(default_factory=list)
    metric_refs: list[str] = Field(default_factory=list)
    event_refs: list[str] = Field(default_factory=list)
    available_channels: list[str] = Field(default_factory=list)
    source_coverage: Optional[float] = None
    confidence: Optional[float] = None
    limitations: list[str] = Field(default_factory=list)
    playback: EvidenceSegmentPlayback


class FrontendEvidenceSegmentsResponse(BaseModel):
    schema_version: Literal["frontend_evidence_segments.v1"]
    analysis_ref: str
    video_availability: Literal["available", "unavailable"]
    video_route: Optional[str] = None
    canonical_window_start_ms: Optional[int] = None
    replay_window_ms: Optional[tuple[int, int]] = None
    segments: list[FrontendEvidenceSegment]


class FrontendAnalysisDataMarker(BaseModel):
    event_ref: str
    kind: str
    relative_ms: int


class FrontendAnalysisDataDistribution(BaseModel):
    kind: str
    count: int


class TargetRelativeErrorRadiusPoint(BaseModel):
    relative_ms: int
    normalized_error_radius: float


class TargetRelativeErrorRadius(BaseModel):
    availability: Literal["available", "unavailable"]
    reason: Optional[str] = None
    points: list[TargetRelativeErrorRadiusPoint]


class FrontendAnalysisDataResponse(BaseModel):
    schema_version: Literal["frontend_analysis_data.v1"]
    analysis_ref: str
    limitations: list[str] = Field(default_factory=list)
    event_markers: list[FrontendAnalysisDataMarker]
    event_distribution: list[FrontendAnalysisDataDistribution]
    target_relative_error_radius: TargetRelativeErrorRadius


class FrontendAnalysisFamilyDataRow(BaseModel):
    kind: Literal[
        "switch_chain",
        "tracking_fixed_window",
        "tracking_loss",
        "tracking_reacquisition",
        "tracking_change_response",
        "static_flick",
    ]
    timing: dict[str, int]
    metrics: dict[str, float]
    limitations: list[str] = Field(default_factory=list)


class FrontendAnalysisFamilyDataResponse(BaseModel):
    schema_version: Literal["frontend_analysis_family_data.v1"]
    analysis_ref: str
    family: Literal["switching", "tracking", "flicking", "unsupported"]
    availability: Literal["available", "unavailable"]
    reason: Optional[str] = None
    limitations: list[str] = Field(default_factory=list)
    total_count: int = 0
    next_offset: Optional[int] = None
    rows: list[FrontendAnalysisFamilyDataRow] = Field(default_factory=list)


class CurrentTrainingItem(BaseModel):
    display_name: Optional[str] = None
    scenario_profile_ref: Optional[str] = None
    scenario_availability: Literal["available", "unavailable"]
    # True/False when the local KovaaK scenario list is readable; None when the
    # install could not be detected (never claim "未装" on a detection failure).
    local_match: Optional[bool] = None
    status: Literal["planned", "active", "completed", "cancelled"]
    practice_condition: Optional[str] = None
    cue: Optional[str] = None
    dose_guardrail: Optional[str] = None
    observation: Optional[str] = None
    retest: Optional[str] = None


class CurrentTrainingResponse(BaseModel):
    schema_version: Literal["current_training.v1"]
    availability: Literal["available", "unavailable"]
    reason: Optional[Literal["no_current_plan"]] = None
    plan_status: Optional[Literal["active", "paused"]] = None
    total_item_count: int
    visible_item_count: int
    limitations: list[str] = Field(default_factory=list)
    items: list[CurrentTrainingItem] = Field(default_factory=list)


class ExternalTelemetryWatchRootUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    watch_root: str


class ExternalTelemetryConfigResponse(BaseModel):
    schema_version: Literal["external_telemetry_config.v1"]
    watch_root: Optional[str] = None
    source: Literal["unset", "confirmed", "automatic"]
    run_count: int
    activation: Literal["not_requested", "activated", "runtime_unavailable", "failed"] = "not_requested"
    # external watcher 健康投影；null/缺省表示 runtime 不可用。与主 KovaaK
    # watcher 的诊断字典互相独立（两者任一失败不影响另一条摄取链）。
    watcher: Optional[dict] = None


class ExternalRunListItem(BaseModel):
    external_run_id: str
    schema_version: str
    source_file: Optional[str] = None
    round: Optional[int] = None
    index_file: Optional[str] = None
    imported_at: Optional[str] = None
    proposal_status: Optional[str] = None
    proposal_label: Optional[str] = None
    proposal_score: Optional[float] = None
    t2k_p50: Optional[float] = None
    n_targets: Optional[int] = None
    spawns: Optional[int] = None
    deaths: Optional[int] = None
    timeouts: Optional[int] = None
    matched_run_ids: list[object] = Field(default_factory=list)
    label_agreement: Optional[str] = None
    quality_issues: list[str] = Field(default_factory=list)


class ExternalRunListResponse(BaseModel):
    schema_version: Literal["external_run_list.v1"]
    total: int
    items: list[ExternalRunListItem]


class ExternalRunDetailResponse(BaseModel):
    schema_version: Literal["external_run_detail.v1"]
    run: dict


# 知识包管理（kb-sdk plan C6；WP-10）。官方档置顶语义由前端处理，
# 列表只含已安装的第三方包。

class KnowledgePackImportRequest(BaseModel):
    """Frontend native picker hands over a local pack directory or zip."""

    model_config = ConfigDict(extra="forbid")

    source_path: str


class KnowledgePackItem(BaseModel):
    pack_id: str
    display_name: str
    author: str
    pack_version: str
    homepage: Optional[str] = None
    installed_at: str
    has_mapping: bool
    valid: bool


class KnowledgePacksResponse(BaseModel):
    """GET /knowledge-packs; activate/delete also return this list shape."""

    active: str
    packs: list[KnowledgePackItem] = Field(default_factory=list)


class KnowledgePackImportResponse(BaseModel):
    pack_id: str
    pack_version: str
    warnings: list[str] = Field(default_factory=list)


class KnowledgePackActivateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    active: str  # "official" | "<pack_id>"


class KnowledgePackActivateResponse(KnowledgePacksResponse):
    warnings: list[str] = Field(default_factory=list)


