use std::borrow::Cow;
use std::io;

use super::{CompanionSpec, HarnessAdapter, session};
use crate::model::{ForegroundCommand, RuntimePolicy};
use std::path::Path;

pub(super) struct Omp;

const SESSION_RULES: session::SessionRules = session::SessionRules {
    name: "omp",
    session_flags: &["--session", "--fork", "--resume", "-r"],
    optional_session_value: true,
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
        "--cwd",
        "--config",
        "--add-dir",
        "--profile",
        "--alias",
        "--smol",
        "--slow",
        "--goal",
        "--plan",
        "--prewalk-into",
        "--plan-yolo-into",
        "--max-time",
        "--service-tier",
        "--system-prompt-template",
        "--provider-session-id",
        "--prompt-cache-key",
        "--hook",
        "--trusted-extension",
        "--plugin-dir",
        "--skills",
        "--approval-mode",
    ],
    relaunch_flag: "--resume",
    inline_relaunch_value: true,
};

impl HarnessAdapter for Omp {
    fn name(&self) -> &'static str {
        "omp"
    }

    fn recognizes(&self, command: &ForegroundCommand) -> bool {
        super::executable_name(command) == Some("omp")
    }

    fn rpc_command(&self, command: ForegroundCommand) -> io::Result<ForegroundCommand> {
        super::rpc_mode(command)
    }

    fn companion(&self, runtime: &RuntimePolicy) -> io::Result<Option<CompanionSpec>> {
        session::companion(
            runtime,
            "PI_CODING_AGENT_DIR",
            Path::new(".omp"),
            Some("PI_CONFIG_DIR"),
            include_str!("../../assets/omp/runroom-agent-state.ts"),
        )
    }

    fn session_agent(&self) -> Option<&'static str> {
        Some("omp")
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
}
