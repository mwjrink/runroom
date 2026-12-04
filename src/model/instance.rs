//! Lifecycle state for one supervised foreground process tree.

use super::{InstanceId, ProcessId, ResolvedWorkspace, ResourceLimits};

/// Verified Herdr identity supplied by the foreground launcher.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct HerdrContext {
    pub workspace_id: Option<String>,
    pub pane_id: Option<String>,
    pub session_name: Option<String>,
}

/// Observable lifecycle state reported by the daemon.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceState {
    Starting,
    Running,
    Stopping,
    Exited,
    Failed,
}

/// Authoritative cgroup suspension state, independent of workload activity.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FreezerState {
    #[default]
    Thawed,
    Freezing,
    Frozen,
    Thawing,
}

impl FreezerState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Thawed => "thawed",
            Self::Freezing => "freezing",
            Self::Frozen => "frozen",
            Self::Thawing => "thawing",
        }
    }
}

/// Durable registration joining an instance to its workspace and managed scope.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct InstanceRecord {
    pub id: InstanceId,
    pub scope_handle: String,
    pub workspace: ResolvedWorkspace,
    pub profile: String,
    /// Frozen launcher-selected Herdr identity; activity reporters cannot override it.
    pub agent_label: String,
    /// Trusted resolved launcher arguments, never supplied by activity reporters.
    pub replay_arguments: Vec<String>,
    pub limits: ResourceLimits,
    pub leader: ProcessId,
    pub state: InstanceState,
    pub freezer_state: FreezerState,
    pub activity: Option<ActivityUpdate>,
    pub herdr: Option<HerdrContext>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

/// User-visible workload activity stored locally and optionally forwarded to Herdr.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityState {
    Working,
    Idle,
    Blocked,
}

/// Activity update attributed from the caller's supervised process scope.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct ActivityUpdate {
    pub state: ActivityState,
    pub message: Option<String>,
    /// Adapter-private metadata; the field name is retained for wire v2 compatibility.
    pub session: Option<serde_json::Value>,
}

/// Requested shutdown behavior for one supervised instance.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StopMode {
    Graceful,
    Force,
}
