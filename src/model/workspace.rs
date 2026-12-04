//! Backend-neutral project and workspace state.

use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use serde::ser::{Serialize, SerializeStruct, Serializer};

use super::ProjectId;

/// Canonical project resolved by the selected workspace backend.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CanonicalProject {
    pub id: ProjectId,
    pub primary_checkout: PathBuf,
}

/// Chooses the exact current directory, primary workspace, or one named workspace.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum WorkspaceSelection {
    /// Use the backend's primary workspace and current change/branch name.
    #[default]
    Primary,
    /// Find or create a named workspace scoped to this project.
    Named(super::WorkspaceName),
    /// Use the launcher's exact current directory without project discovery.
    Here,
}

/// Indicates how the actual workspace was resolved.
#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceOrigin {
    Primary,
    Created,
    Existing,
    Directory,
}

/// Backend-owned host mount required for a resolved workspace to function.
///
/// The launcher decides its access mode from the selected runtime profile.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceSupportMount {
    pub source: PathBuf,
    pub destination: PathBuf,
}

/// One actual filesystem workspace selected by the daemon.
///
/// `change_name` is backend-neutral presentation metadata: a Git backend may
/// return a branch, while Jujutsu or Lore may return their corresponding name.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedWorkspace {
    pub project: ProjectId,
    /// Canonical primary checkout used for project-level configuration.
    pub primary_checkout: PathBuf,
    pub selection: WorkspaceSelection,
    pub path: PathBuf,
    pub change_name: Option<String>,
    pub origin: WorkspaceOrigin,
    pub support_mounts: Vec<WorkspaceSupportMount>,
}

// Keep CLI paths readable without replacing bytes in non-UTF-8 paths.
struct SerializedPath<'a>(&'a Path);

impl Serialize for SerializedPath<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0.to_str() {
            Some(path) => serializer.serialize_str(path),
            None => serializer.serialize_bytes(self.0.as_os_str().as_bytes()),
        }
    }
}

impl Serialize for WorkspaceSupportMount {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut mount = serializer.serialize_struct("WorkspaceSupportMount", 2)?;
        mount.serialize_field("source", &SerializedPath(&self.source))?;
        mount.serialize_field("destination", &SerializedPath(&self.destination))?;
        mount.end()
    }
}

impl Serialize for ResolvedWorkspace {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let name = match &self.selection {
            WorkspaceSelection::Named(name) => Some(name.0.as_str()),
            WorkspaceSelection::Primary | WorkspaceSelection::Here => None,
        };
        let mut workspace = serializer.serialize_struct("ResolvedWorkspace", 8)?;
        workspace.serialize_field("project", &self.project)?;
        workspace.serialize_field("primary_checkout", &SerializedPath(&self.primary_checkout))?;
        workspace.serialize_field("name", &name)?;
        workspace.serialize_field("here", &matches!(self.selection, WorkspaceSelection::Here))?;
        workspace.serialize_field("path", &SerializedPath(&self.path))?;
        workspace.serialize_field("change_name", &self.change_name)?;
        workspace.serialize_field("origin", &self.origin)?;
        workspace.serialize_field("support_mounts", &self.support_mounts)?;
        workspace.end()
    }
}

/// One named worktree safely removed from disk. Its Git branch is retained.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RetiredWorkspace {
    pub project: ProjectId,
    pub name: super::WorkspaceName,
    pub path: PathBuf,
    pub branch: String,
}

/// Stale linked-worktree metadata removed by one explicit repair.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PrunedWorktrees {
    pub project: ProjectId,
    pub paths: Vec<PathBuf>,
}
