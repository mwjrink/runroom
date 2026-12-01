//! Harness-specific capabilities selected independently of the foreground executable.

use std::borrow::Cow;
use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::model::{ForegroundCommand, RuntimePolicy};

mod generic;
mod omp;
mod pi;
mod session;

/// Trusted launch-policy selection; `None` uses the generic adapter.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HarnessAdapterKind {
    #[default]
    Auto,
    None,
    Pi,
    Omp,
}

impl HarnessAdapterKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::None => "none",
            Self::Pi => "pi",
            Self::Omp => "omp",
        }
    }
}

impl FromStr for HarnessAdapterKind {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "auto" => Ok(Self::Auto),
            "none" => Ok(Self::None),
            "pi" => Ok(Self::Pi),
            "omp" => Ok(Self::Omp),
            _ => Err(format!(
                "unknown harness adapter {value:?}; expected auto, none, pi, or omp"
            )),
        }
    }
}

/// Immutable companion source and its validated sandbox destination.
pub struct CompanionSpec {
    pub source: &'static str,
    pub destination: PathBuf,
}

/// All harness-owned launch, reporting, relaunch, and worker capabilities.
///
/// Optional hooks default to no companion or generic command handling.
/// Unsupported executable operations return an error rather than fake success.
pub trait HarnessAdapter: Send + Sync {
    fn name(&self) -> &'static str;

    fn recognizes(&self, _command: &ForegroundCommand) -> bool {
        false
    }

    /// Select a pipe-driven RPC command. Generic harnesses use their configured command.
    ///
    /// # Errors
    /// Returns an error when the command selects an incompatible protocol mode.
    fn rpc_command(&self, command: ForegroundCommand) -> io::Result<ForegroundCommand> {
        Ok(command)
    }

    /// Describe an optional companion to inject into the runtime.
    ///
    /// # Errors
    ///
    /// Returns an error when an adapter's runtime destination is invalid.
    fn companion(&self, _runtime: &RuntimePolicy) -> io::Result<Option<CompanionSpec>> {
        Ok(None)
    }

    fn session_agent(&self) -> Option<&'static str> {
        None
    }

    /// Validate adapter-owned reporting metadata without constructing a command.
    ///
    /// # Errors
    ///
    /// Returns an error for unsupported schemas, authority, or argument bounds.
    fn validate_metadata(&self, metadata: &serde_json::Value) -> io::Result<()> {
        generic::validate_metadata(metadata)
    }

    /// Preserve the trusted executable and change only adapter-approved arguments.
    ///
    /// # Errors
    ///
    /// Returns an error when reported metadata cannot produce a valid command.
    fn relaunch_command<'a>(
        &self,
        command: &'a ForegroundCommand,
        metadata: Option<&serde_json::Value>,
    ) -> io::Result<Cow<'a, ForegroundCommand>> {
        generic::relaunch_command(command, metadata)
    }

    /// Configure the root command; generic handling only appends supplied arguments.
    ///
    /// # Errors
    ///
    /// Returns an error when harness-specific project context is invalid.
    fn root_command(
        &self,
        command: ForegroundCommand,
        _project_root: &Path,
        arguments: Vec<String>,
    ) -> io::Result<ForegroundCommand> {
        Ok(generic::root_command(command, arguments))
    }

    /// Execute an isolated atomic worker when the selected harness supports it.
    ///
    /// # Errors
    ///
    /// Returns `Unsupported` without worker support, or the worker's execution error.
    fn run_atomic_worker(&self, _request_path: &Path) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            format!(
                "harness adapter {} does not support atomic workers",
                self.name()
            ),
        ))
    }
}

static GENERIC: generic::Generic = generic::Generic;
static PI: pi::Pi = pi::Pi;
static OMP: omp::Omp = omp::Omp;

/// Select from trusted configuration, using generic behavior for unknown commands.
#[must_use]
pub fn select(
    kind: HarnessAdapterKind,
    command: &ForegroundCommand,
) -> &'static dyn HarnessAdapter {
    match kind {
        HarnessAdapterKind::Auto if PI.recognizes(command) => &PI,
        HarnessAdapterKind::Auto if OMP.recognizes(command) => &OMP,
        HarnessAdapterKind::Auto | HarnessAdapterKind::None => &GENERIC,
        HarnessAdapterKind::Pi => &PI,
        HarnessAdapterKind::Omp => &OMP,
    }
}

/// Select an adapter for an operation with no foreground command to recognize.
///
/// # Errors
///
/// Returns an error for `Auto`; the caller must supply an explicit adapter.
pub fn select_explicit(kind: HarnessAdapterKind) -> io::Result<&'static dyn HarnessAdapter> {
    match kind {
        HarnessAdapterKind::Auto => Err(invalid(
            "this operation requires an explicit harness adapter",
        )),
        HarnessAdapterKind::None => Ok(&GENERIC),
        HarnessAdapterKind::Pi => Ok(&PI),
        HarnessAdapterKind::Omp => Ok(&OMP),
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn executable_name(command: &ForegroundCommand) -> Option<&str> {
    command
        .executable
        .file_name()
        .and_then(|name| name.to_str())
}

fn rpc_mode(mut command: ForegroundCommand) -> io::Result<ForegroundCommand> {
    let mut mode = None;
    let mut arguments = command.arguments.iter();
    while let Some(argument) = arguments.next() {
        if argument == "--" {
            break;
        }
        if argument == "--mode" {
            mode = Some(
                arguments
                    .next()
                    .ok_or_else(|| invalid("--mode requires a value"))?
                    .as_os_str(),
            );
        } else if let Some(value) = argument
            .to_str()
            .and_then(|text| text.strip_prefix("--mode="))
        {
            mode = Some(std::ffi::OsStr::new(value));
        }
    }
    if let Some(mode) = mode {
        if mode != "rpc" {
            return Err(invalid(
                "managed RPC requires --mode rpc; remove the conflicting harness mode",
            ));
        }
    } else {
        let index = command
            .arguments
            .iter()
            .position(|argument| argument == "--")
            .unwrap_or(command.arguments.len());
        command.arguments.splice(
            index..index,
            [OsString::from("--mode"), OsString::from("rpc")],
        );
    }
    Ok(command)
}
#[cfg(test)]
mod tests;
