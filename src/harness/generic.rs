use std::borrow::Cow;
use std::ffi::OsString;
use std::io;

use super::{HarnessAdapter, invalid};
use crate::model::ForegroundCommand;

pub(super) struct Generic;

impl HarnessAdapter for Generic {
    fn name(&self) -> &'static str {
        "generic"
    }
}

pub(super) fn relaunch_command<'a>(
    command: &'a ForegroundCommand,
    metadata: Option<&serde_json::Value>,
) -> io::Result<Cow<'a, ForegroundCommand>> {
    let Some(metadata) = metadata else {
        return Ok(Cow::Borrowed(command));
    };
    let reported = arguments(metadata)?;
    Ok(Cow::Owned(ForegroundCommand {
        executable: command.executable.clone(),
        arguments: reported
            .iter()
            .map(|value| OsString::from(value.as_str().expect("validated string argument")))
            .collect(),
    }))
}

pub(super) fn validate_metadata(metadata: &serde_json::Value) -> io::Result<()> {
    arguments(metadata).map(|_| ())
}

fn arguments(metadata: &serde_json::Value) -> io::Result<&[serde_json::Value]> {
    let object = metadata
        .as_object()
        .filter(|object| object.len() == 1)
        .ok_or_else(|| invalid("generic relaunch metadata must contain only arguments"))?;
    let reported = object
        .get("arguments")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| invalid("generic relaunch arguments must be an array of strings"))?;
    if reported.len() > 512 {
        return Err(invalid("generic relaunch arguments exceed 512 arguments"));
    }
    let mut total = 0_usize;
    for value in reported {
        let argument = value
            .as_str()
            .ok_or_else(|| invalid("generic relaunch arguments must be strings"))?;
        total = total
            .checked_add(argument.len())
            .ok_or_else(|| invalid("generic relaunch arguments exceed 8192 bytes"))?;
        if total > 8192 || argument.contains('\0') {
            return Err(invalid(
                "generic relaunch arguments exceed 8192 bytes or contain NUL",
            ));
        }
    }
    Ok(reported)
}

pub(super) fn root_command(
    mut command: ForegroundCommand,
    supplied: Vec<String>,
) -> ForegroundCommand {
    command
        .arguments
        .extend(supplied.into_iter().map(OsString::from));
    command
}
