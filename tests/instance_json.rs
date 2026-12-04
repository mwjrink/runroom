use std::io::{Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::process::Command;
use std::thread;
use std::time::Duration;

use runroom::protocol::{APP_VERSION, CONTROL_WIRE_VERSION};
use serde_json::{Value, json};

fn read_frame(stream: &mut UnixStream) -> Vec<u8> {
    let mut length = [0; 4];
    stream.read_exact(&mut length).unwrap();
    let mut payload = vec![0; u32::from_be_bytes(length) as usize];
    stream.read_exact(&mut payload).unwrap();
    payload
}

fn write_frame(stream: &mut UnixStream, header: &[u8], body: &[u8]) {
    let length = u32::try_from(header.len() + body.len()).unwrap();
    stream.write_all(&length.to_be_bytes()).unwrap();
    stream.write_all(header).unwrap();
    stream.write_all(body).unwrap();
}

#[test]
fn instance_json_control_contract() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("control.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let expected = json!({
        "id": "instance-1", "scope_handle": "runroom-example.scope",
        "workspace": {
            "project": "example", "primary_checkout": "/work space", "name": null,
            "here": true, "path": "/work space", "change_name": null,
            "origin": "directory", "support_mounts": []
        },
        "profile": "native", "agent_label": "worker",
        "replay_arguments": ["--socket", "/run/control.sock", "--harness-adapter", "omp",
                             "--mount", "/host:/room", "--command", "printf 'a b'"],
        "limits": {"memory_max_bytes": null, "tasks_max": 64, "cpu_quota_basis_points": null,
                   "cpu_cores": null, "cpu_count": null},
        "leader": 42, "state": "running", "freezer_state": "thawed",
        "activity": {"state": "idle", "message": "Waiting", "session": null},
        "herdr": null, "created_at_ms": 1, "updated_at_ms": 2
    });
    let mut wire = expected.clone();
    for key in ["path", "primary_checkout"] {
        wire["workspace"][key] = json!(b"/work space");
    }
    let mut wire_stopped = wire.clone();
    wire_stopped["state"] = json!("stopping");
    let mut stopped = expected.clone();
    stopped["state"] = json!("stopping");

    let exchanges = [
        (
            vec!["list", "--limit", "100"],
            json!({"type": "list_instances", "after": null, "limit": 100}),
            json!({"Ok": {"type": "instances", "instances": [wire]}}),
            Some(json!([expected])),
        ),
        (
            vec!["list", "--after", "instance-1", "--limit", "100"],
            json!({"type": "list_instances", "after": "instance-1", "limit": 100}),
            json!({"Ok": {"type": "instances", "instances": []}}),
            Some(json!([])),
        ),
        (
            vec!["get", "missing"],
            json!({"type": "get_instance", "id": "missing"}),
            json!({"Ok": {"type": "instance", "instance": null}}),
            Some(Value::Null),
        ),
        (
            vec!["stop", "instance-1", "--mode", "force"],
            json!({"type": "stop_instance", "id": "instance-1", "mode": "force"}),
            json!({"Ok": {"type": "instance_stopped", "instance": wire_stopped}}),
            Some(stopped),
        ),
        (
            vec!["get", "instance-1"],
            json!({"type": "get_instance", "id": "instance-1"}),
            json!({"Ok": {"type": "instance", "instance": wire}}),
            Some(expected),
        ),
        (
            vec!["get", "denied"],
            json!({"type": "get_instance", "id": "denied"}),
            json!({"Err": {"code": "permission_denied", "message": "denied by daemon"}}),
            None,
        ),
    ];
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_runroom"))
            .env("XDG_CONFIG_HOME", dir.path())
            .args(["instance", "--socket"])
            .arg(&socket)
            .args(args)
            .arg("--json")
            .output()
            .unwrap()
    };
    for (args, operation, result, expected_stdout) in exchanges {
        let listener = listener.try_clone().unwrap();
        let daemon = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let _hello = read_frame(&mut stream);
            let magic = [b'R', b'R', b'M', CONTROL_WIRE_VERSION];
            let mut header = [0; 6];
            header[..4].copy_from_slice(&magic);
            header[4] = 2;
            write_frame(&mut stream, &header, APP_VERSION.as_bytes());
            let request = read_frame(&mut stream);
            let request: Value = serde_json::from_slice(&request[5..]).unwrap();
            assert_eq!(request["operation"], operation);
            let response = json!({"request_id": request["request_id"], "result": result});
            header[4] = 4;
            write_frame(
                &mut stream,
                &header[..5],
                &serde_json::to_vec(&response).unwrap(),
            );
        });
        let output = run(&args);
        assert_eq!(
            output.status.success(),
            expected_stdout.is_some(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        match expected_stdout {
            Some(expected) => assert_eq!(
                serde_json::from_slice::<Value>(&output.stdout).unwrap(),
                expected
            ),
            None => {
                assert!(output.stdout.is_empty());
                assert!(String::from_utf8_lossy(&output.stderr).contains("denied by daemon"));
            }
        }
        daemon.join().unwrap();
    }
    drop(listener);
    let output = run(&["get", "instance-1"]);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}
