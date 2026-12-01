use std::borrow::Cow;
use std::ffi::OsString;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use serde::Deserialize;

use super::{CompanionSpec, invalid};
use crate::model::{ForegroundCommand, RuntimePolicy};

pub(super) fn companion(
    runtime: &RuntimePolicy,
    agent_directory_environment: &str,
    default_config_directory: &Path,
    config_directory_environment: Option<&str>,
    source: &'static str,
) -> io::Result<Option<CompanionSpec>> {
    let projected = |name| {
        runtime
            .environment
            .iter()
            .rev()
            .find(|variable| variable.name == name)
            .map(|variable| Path::new(&variable.value))
    };
    let agent_directory = if let Some(directory) = projected(agent_directory_environment) {
        directory.to_owned()
    } else {
        let home = projected("HOME")
            .or(runtime.home.as_deref())
            .ok_or_else(|| invalid("agent companion requires a runtime HOME"))?;
        let config_directory = config_directory_environment
            .and_then(projected)
            .unwrap_or(default_config_directory);
        home.join(config_directory).join("agent")
    };
    let destination = agent_directory.join("extensions/runroom-agent-state.ts");
    if !destination.is_absolute()
        || destination.as_os_str().as_bytes().contains(&0)
        || destination.as_os_str().as_bytes()[1..]
            .split(|byte| *byte == b'/')
            .any(|component| component.is_empty() || component == b"." || component == b"..")
    {
        return Err(invalid(format!(
            "agent extension destination must be normalized, absolute, and contain no NUL: {}",
            destination.display(),
        )));
    }
    Ok(Some(CompanionSpec {
        source,
        destination,
    }))
}

pub(super) struct SessionRules {
    pub name: &'static str,
    pub session_flags: &'static [&'static str],
    pub optional_session_value: bool,
    pub value_flags: &'static [&'static str],
    pub relaunch_flag: &'static str,
    pub inline_relaunch_value: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Session<'a> {
    #[serde(borrow)]
    agent: &'a str,
    #[serde(borrow)]
    reference: &'a str,
}

fn session<'a>(metadata: &'a serde_json::Value, name: &str) -> io::Result<Session<'a>> {
    let session: Session<'_> =
        Session::deserialize(metadata).map_err(|error| invalid(error.to_string()))?;
    if session.agent != name {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "reported session provider does not match the selected harness adapter",
        ));
    }
    if session.reference.is_empty()
        || session.reference.len() > 4096
        || session.reference.chars().any(char::is_control)
    {
        return Err(invalid(
            "session reference is empty, exceeds 4096 bytes, or contains control characters",
        ));
    }
    Ok(session)
}

pub(super) fn validate_metadata(metadata: &serde_json::Value, name: &str) -> io::Result<()> {
    session(metadata, name).map(|_| ())
}

pub(super) fn relaunch<'a>(
    command: &'a ForegroundCommand,
    metadata: Option<&serde_json::Value>,
    rules: &SessionRules,
) -> io::Result<Cow<'a, ForegroundCommand>> {
    let Some(metadata) = metadata else {
        return Ok(Cow::Borrowed(command));
    };
    let session = session(metadata, rules.name)?;
    let mut arguments = command.arguments.clone();
    let mut index = 0;
    let mut separator = None;
    while index < arguments.len() {
        // Non-UTF-8 arguments are opaque, never option names.
        let Some(argument) = arguments[index].to_str() else {
            index += 1;
            continue;
        };
        let flag = argument.split_once('=').map_or(argument, |(flag, _)| flag);
        let inline = flag.len() != argument.len();
        if rules.session_flags.contains(&flag) {
            let remove_value = !inline
                && arguments.get(index + 1).is_some_and(|value| {
                    !rules.optional_session_value
                        || (!value.is_empty() && !value.as_bytes().starts_with(b"-"))
                });
            arguments.remove(index);
            if remove_value {
                arguments.remove(index);
            }
        } else if matches!(
            flag,
            "--resume" | "-r" | "--continue" | "-c" | "--no-session"
        ) {
            arguments.remove(index);
        } else if argument == "--" {
            separator = Some(index);
            break;
        } else {
            index += if !inline && rules.value_flags.contains(&flag) {
                2
            } else {
                1
            };
        }
    }
    let insert = separator.unwrap_or(arguments.len());
    if rules.inline_relaunch_value {
        arguments.insert(
            insert,
            OsString::from(format!("{}={}", rules.relaunch_flag, session.reference)),
        );
    } else {
        arguments.insert(insert, OsString::from(rules.relaunch_flag));
        arguments.insert(insert + 1, OsString::from(session.reference));
    }
    Ok(Cow::Owned(ForegroundCommand {
        executable: command.executable.clone(),
        arguments,
    }))
}
