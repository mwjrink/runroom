use std::borrow::Cow;
use std::io;
use std::path::Path;

use super::{CompanionSpec, HarnessAdapter, session};
use crate::model::{ForegroundCommand, RuntimePolicy};

mod atomic;

pub(super) struct Pi;

const SESSION_RULES: session::SessionRules = session::SessionRules {
    name: "pi",
    session_flags: &["--session", "--fork", "--session-id"],
    optional_session_value: false,
    value_flags: &[
        "--provider",
        "--model",
        "--api-key",
        "--system-prompt",
        "--append-system-prompt",
        "--mode",
        "--thinking",
        "--session-dir",
        "--models",
        "--tools",
        "--export",
        "--extension",
        "-e",
        "--name",
        "-n",
        "-t",
        "--exclude-tools",
        "-xt",
        "--skill",
        "--prompt-template",
        "--theme",
        "--use-theme",
        "--tui-mode",
    ],
    relaunch_flag: "--session",
    inline_relaunch_value: false,
};

impl HarnessAdapter for Pi {
    fn name(&self) -> &'static str {
        "pi"
    }

    fn recognizes(&self, command: &ForegroundCommand) -> bool {
        super::executable_name(command) == Some("pi")
    }

    fn rpc_command(&self, command: ForegroundCommand) -> io::Result<ForegroundCommand> {
        super::rpc_mode(command)
    }

    fn companion(&self, runtime: &RuntimePolicy) -> io::Result<Option<CompanionSpec>> {
        session::companion(
            runtime,
            "PI_CODING_AGENT_DIR",
            Path::new(".pi"),
            None,
            include_str!("../../assets/pi/runroom-agent-state.ts"),
        )
    }

    fn session_agent(&self) -> Option<&'static str> {
        Some("pi")
    }

    fn validate_metadata(&self, metadata: &serde_json::Value) -> io::Result<()> {
        session::validate_metadata(metadata, self.name())
    }

    fn relaunch_command<'a>(
        &self,
        command: &'a ForegroundCommand,
        metadata: Option<&serde_json::Value>,
    ) -> io::Result<Cow<'a, ForegroundCommand>> {
        session::relaunch(command, metadata, &SESSION_RULES)
    }

    fn root_command(
        &self,
        mut command: ForegroundCommand,
        project_root: &Path,
        supplied: Vec<String>,
    ) -> io::Result<ForegroundCommand> {
        let project_name = project_root
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| super::invalid("project root has no UTF-8 basename"))?;
        command.arguments.reserve(supplied.len() + 2);
        command.arguments.push("--name".into());
        command
            .arguments
            .push(format!("root:{project_name}").into());
        command
            .arguments
            .extend(supplied.into_iter().map(std::ffi::OsString::from));
        Ok(command)
    }

    fn run_atomic_worker(&self, request_path: &Path) -> io::Result<()> {
        atomic::run_atomic_worker(request_path)
    }
}
