use super::*;
use crate::model::EnvironmentVariable;
use serde_json::json;
use std::ffi::OsString;
use std::os::unix::ffi::OsStrExt;

fn command(text: &str) -> ForegroundCommand {
    let words = shell_words::split(text).unwrap();
    ForegroundCommand {
        executable: PathBuf::from(&words[0]),
        arguments: words[1..].iter().map(OsString::from).collect(),
    }
}

#[test]
fn rpc_launch_enforces_protocol_without_rewriting_generic_commands() {
    for adapter in [HarnessAdapterKind::Pi, HarnessAdapterKind::Omp] {
        let original = command("renamed-agent --session saved -- positional");
        let rpc = select(adapter, &original).rpc_command(original).unwrap();
        assert_eq!(
            rpc.arguments,
            ["--session", "saved", "--mode", "rpc", "--", "positional"].map(OsString::from)
        );
        for invalid in [
            "agent --mode interactive",
            "agent --mode=rpc-ui",
            "agent --mode",
        ] {
            let original = command(invalid);
            assert!(select(adapter, &original).rpc_command(original).is_err());
        }
        let explicit = command("agent --mode=rpc --session saved");
        assert_eq!(
            select(adapter, &explicit)
                .rpc_command(explicit.clone())
                .unwrap(),
            explicit
        );
    }
    let original = command("custom --mode vendor-protocol --session opaque");
    assert_eq!(
        select(HarnessAdapterKind::None, &original)
            .rpc_command(original.clone())
            .unwrap(),
        original
    );
}

fn runtime() -> RuntimePolicy {
    RuntimePolicy {
        kind: crate::model::RuntimeKind::Native,
        network: crate::model::NetworkMode::None,
        port_forwards: vec![],
        bind_mounts: vec![],
        devices: vec![],
        environment: vec![],
        home: Some(PathBuf::from("/home/agent")),
    }
}

fn environment(runtime: &mut RuntimePolicy, name: &str, value: &str) {
    runtime.environment.push(EnvironmentVariable {
        name: name.to_owned(),
        value: value.into(),
    });
}

#[test]
fn selection_and_explicit_capabilities() {
    for (executable, expected) in [
        ("/opt/pi", "pi"),
        ("omp", "omp"),
        ("python", "generic"),
        ("pi-wrapper", "generic"),
    ] {
        assert_eq!(
            select(HarnessAdapterKind::Auto, &command(executable)).name(),
            expected
        );
    }
    let cmd = command("pi --model fast");
    let generic = select(HarnessAdapterKind::None, &cmd);
    assert_eq!(generic.session_agent(), None);
    assert!(generic.companion(&runtime()).unwrap().is_none());
    assert_eq!(
        generic
            .run_atomic_worker(Path::new("/unused"))
            .unwrap_err()
            .kind(),
        io::ErrorKind::Unsupported
    );
    assert_eq!(
        select_explicit(HarnessAdapterKind::Omp)
            .unwrap()
            .run_atomic_worker(Path::new("/unused"))
            .unwrap_err()
            .kind(),
        io::ErrorKind::Unsupported
    );
    assert!(select_explicit(HarnessAdapterKind::Auto).is_err());
    for kind in [
        HarnessAdapterKind::Auto,
        HarnessAdapterKind::None,
        HarnessAdapterKind::Pi,
        HarnessAdapterKind::Omp,
    ] {
        assert_eq!(kind.as_str().parse::<HarnessAdapterKind>().unwrap(), kind);
        assert_eq!(serde_json::to_value(kind).unwrap(), json!(kind.as_str()));
    }
    assert!("other".parse::<HarnessAdapterKind>().is_err());
}

#[test]
fn generic_preserves_opaque_command_and_only_replaces_arguments() {
    use std::os::unix::ffi::OsStringExt;
    let cmd = ForegroundCommand {
        executable: PathBuf::from("/trusted/app"),
        arguments: vec![OsString::from_vec(vec![0xff])],
    };
    let adapter = select(HarnessAdapterKind::Auto, &cmd);
    assert_eq!(adapter.relaunch_command(&cmd, None).unwrap().as_ref(), &cmd);
    let report = json!({"arguments": ["", "line\nbreak", "--resume"]});
    let replacement = adapter.relaunch_command(&cmd, Some(&report)).unwrap();
    assert_eq!(replacement.executable, cmd.executable);
    assert_eq!(
        replacement.arguments,
        vec![
            OsString::from(""),
            OsString::from("line\nbreak"),
            OsString::from("--resume")
        ]
    );
    for invalid_report in [
        json!({"executable": "/evil", "arguments": []}),
        json!({"arguments": [1]}),
        json!({"arguments": ["bad\u{0}"]}),
        json!({"arguments": ["x".repeat(8193)]}),
        json!({"arguments": vec![""; 513]}),
        json!({"agent": "pi", "reference": "id"}),
        json!(null),
    ] {
        assert!(
            adapter
                .relaunch_command(&cmd, Some(&invalid_report))
                .is_err()
        );
    }
}

#[test]
fn provider_replacement_retains_configured_flags_and_is_repeatable() {
    for (kind, text, expected) in [
        (
            HarnessAdapterKind::Pi,
            "/opt/pi --model fast --session '/old session.json' --thinking high --continue",
            "--model fast --thinking high --session \"/new session's file.json\"",
        ),
        (
            HarnessAdapterKind::Omp,
            "/opt/omp --model fast --resume=old --thinking high --resume --continue",
            "--model fast --thinking high \"--resume=/new session's file.json\"",
        ),
    ] {
        let cmd = command(text);
        let adapter = select(kind, &cmd);
        let report = json!({"agent": adapter.name(), "reference": "/new session's file.json"});
        let next = adapter.relaunch_command(&cmd, Some(&report)).unwrap();
        assert_eq!(next.executable, cmd.executable);
        assert_eq!(
            next.arguments,
            shell_words::split(expected)
                .unwrap()
                .into_iter()
                .map(OsString::from)
                .collect::<Vec<_>>()
        );
        let changed = json!({"agent": adapter.name(), "reference": "replacement-id"});
        let final_command = adapter.relaunch_command(&next, Some(&changed)).unwrap();
        assert!(!final_command.arguments.iter().any(|value| {
            value
                .as_bytes()
                .windows(12)
                .any(|bytes| bytes == b"/new session")
        }));
        assert!(
            final_command
                .arguments
                .iter()
                .any(|value| value.to_string_lossy().contains("replacement-id"))
        );
    }
}

#[test]
fn pi_boolean_resume_preserves_prompt_flag_values_and_separator() {
    let cmd = command(
        "pi --system-prompt --resume --resume 'keep this prompt' --session-id old --fork /old.json --session-dir /saved -- --resume",
    );
    let report = json!({"agent": "pi", "reference": "/new.json"});
    let next = select(HarnessAdapterKind::Pi, &cmd)
        .relaunch_command(&cmd, Some(&report))
        .unwrap();
    assert_eq!(next.arguments, command("pi --system-prompt --resume 'keep this prompt' --session-dir /saved --session /new.json -- --resume").arguments);
}

#[test]
fn omp_optional_resume_values_and_provider_specific_flag_values() {
    let cmd = command("omp --config --resume -r --continue --resume=old --fork id -- --resume");
    let report = json!({"agent": "omp", "reference": "new"});
    let next = select(HarnessAdapterKind::Omp, &cmd)
        .relaunch_command(&cmd, Some(&report))
        .unwrap();
    assert_eq!(
        next.arguments,
        command("omp --config --resume --resume=new -- --resume").arguments
    );
    for (kind, flag) in [
        (HarnessAdapterKind::Pi, "--skill"),
        (HarnessAdapterKind::Omp, "--approval-mode"),
    ] {
        let cmd = command(&format!("renamed {flag} --continue --resume"));
        let adapter = select(kind, &cmd);
        let report = json!({"agent": adapter.name(), "reference": "new"});
        let next = adapter.relaunch_command(&cmd, Some(&report)).unwrap();
        assert_eq!(next.arguments[1], "--continue");
        assert_eq!(next.executable, cmd.executable);
    }
}

#[test]
fn provider_schema_and_authority_are_private_and_strict() {
    let cmd = command("renamed");
    for kind in [HarnessAdapterKind::Pi, HarnessAdapterKind::Omp] {
        let adapter = select(kind, &cmd);
        assert_eq!(adapter.session_agent(), Some(adapter.name()));
        assert_eq!(adapter.relaunch_command(&cmd, None).unwrap().as_ref(), &cmd);
        for report in [
            json!({"agent": "other", "reference": "id"}),
            json!({"agent": adapter.name(), "reference": ""}),
            json!({"agent": adapter.name(), "reference": "bad\npath"}),
            json!({"agent": adapter.name(), "reference": "x".repeat(4097)}),
            json!({"agent": adapter.name(), "reference": "id", "executable": "/evil"}),
            json!({"arguments": []}),
        ] {
            assert!(adapter.relaunch_command(&cmd, Some(&report)).is_err());
        }
    }
    let cmd = command("omp");
    assert_eq!(
        select(HarnessAdapterKind::Auto, &cmd)
            .relaunch_command(&cmd, Some(&json!({"agent": "pi", "reference": "id"})))
            .unwrap_err()
            .kind(),
        io::ErrorKind::PermissionDenied
    );
}

#[test]
fn companions_preserve_projected_destinations_and_sources() {
    let mut policy = runtime();
    let pi = select_explicit(HarnessAdapterKind::Pi).unwrap();
    let omp = select_explicit(HarnessAdapterKind::Omp).unwrap();
    assert_eq!(
        pi.companion(&policy).unwrap().unwrap().destination,
        PathBuf::from("/home/agent/.pi/agent/extensions/runroom-agent-state.ts")
    );
    assert_eq!(
        omp.companion(&policy).unwrap().unwrap().destination,
        PathBuf::from("/home/agent/.omp/agent/extensions/runroom-agent-state.ts")
    );
    environment(&mut policy, "HOME", "/first");
    environment(&mut policy, "HOME", "/projected");
    environment(&mut policy, "PI_CONFIG_DIR", "custom");
    assert_eq!(
        omp.companion(&policy).unwrap().unwrap().destination,
        PathBuf::from("/projected/custom/agent/extensions/runroom-agent-state.ts")
    );
    assert_eq!(
        pi.companion(&policy).unwrap().unwrap().destination,
        PathBuf::from("/projected/.pi/agent/extensions/runroom-agent-state.ts")
    );
    environment(&mut policy, "PI_CONFIG_DIR", "/absolute/config");
    assert_eq!(
        omp.companion(&policy).unwrap().unwrap().destination,
        PathBuf::from("/absolute/config/agent/extensions/runroom-agent-state.ts")
    );
    environment(&mut policy, "PI_CODING_AGENT_DIR", "/override");
    for adapter in [pi, omp] {
        let spec = adapter.companion(&policy).unwrap().unwrap();
        assert_eq!(
            spec.destination,
            PathBuf::from("/override/extensions/runroom-agent-state.ts")
        );
    }
    for value in [
        "relative",
        "/bad/../path",
        "/bad/./path",
        "/bad//path",
        "/bad\0path",
    ] {
        environment(&mut policy, "PI_CODING_AGENT_DIR", value);
        assert!(pi.companion(&policy).is_err());
        assert!(omp.companion(&policy).is_err());
    }
    let mut missing = runtime();
    missing.home = None;
    assert!(pi.companion(&missing).is_err());
    assert!(omp.companion(&missing).is_err());
    assert!(
        select(HarnessAdapterKind::Auto, &command("unknown"))
            .companion(&missing)
            .unwrap()
            .is_none()
    );
}

#[test]
fn root_commands_keep_executable_and_extract_pi_naming() {
    use std::os::unix::ffi::OsStringExt;
    let cmd = command("renamed --model fast");
    let supplied = vec!["--resume".to_owned(), "prompt with\nnewline".to_owned()];
    let pi = select(HarnessAdapterKind::Pi, &cmd);
    let result = pi
        .root_command(cmd.clone(), Path::new("/project/example"), supplied)
        .unwrap();
    assert_eq!(result.executable, cmd.executable);
    assert_eq!(
        result.arguments,
        command("renamed --model fast --name root:example --resume 'prompt with\nnewline'")
            .arguments
    );
    assert_eq!(
        pi.root_command(cmd.clone(), Path::new("/"), Vec::new())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidInput
    );
    let non_utf8 = PathBuf::from(OsString::from_vec(vec![b'/', 0xff]));
    assert!(pi.root_command(cmd, &non_utf8, Vec::new()).is_err());
}
