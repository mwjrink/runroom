use std::fs;
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use runroom::HostClient;
use runroom::backend::{ScopeBackend, SystemdScopeBackend};
use runroom::model::StopMode;
use runroom::process::rpc::{
    RPC_EXIT, RPC_STDERR, RPC_STDIN, RPC_STDOUT, RpcFrame, RpcSession, read_rpc_frame,
    write_rpc_frame,
};
use serde_json::{Value, json};

const WAIT_LIMIT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const PYTHON: &str = "/usr/bin/python3";
const HARNESS: &str = r"
import json, os, sys
count = 0
for line in sys.stdin:
    command = json.loads(line)
    if command['op'] == 'exit':
        sys.exit(command['code'])
    count += 1
    print('diagnostic-' + str(count), file=sys.stderr, flush=True)
    print(json.dumps({'result': command['value'] * 2, 'count': count,
                      'pid': os.getpid(), 'cwd': os.getcwd()}), flush=True)
";

#[test]
fn rpc_controller_reconnect_preserves_harness_and_separates_streams() {
    let fixture = Fixture::new(false);
    let output = fixture.launch(HARNESS, "--rpc");
    assert_success("RPC launch", &output);
    assert!(
        output.stderr.is_empty(),
        "RPC launch must be quiet: {output:?}"
    );
    let id = String::from_utf8(output.stdout).expect("UTF-8 stable RPC ID");
    let id = id.trim();
    assert!(!id.is_empty() && !id.chars().any(char::is_whitespace));

    let sessions = fixture.list();
    assert_eq!(sessions.len(), 1);
    let session = &sessions[0];
    assert_eq!(session.id, id);
    assert_eq!(session.current_directory, fixture.repository);
    assert_eq!(session.profile, "native");
    assert_eq!(session.adapter.as_str(), "none");
    assert!(!session.attached);
    assert_eq!(session.exit_code, None);
    let instance_id = session
        .instance_id
        .as_ref()
        .expect("registered scope instance ID");
    let client = HostClient::new(&fixture.socket);
    let instances = client
        .list_instances(None, 100)
        .expect("list managed instances");
    assert!(
        instances
            .iter()
            .any(|instance| &instance.id.0 == instance_id)
    );
    let cgroup = fs::read_to_string(format!("/proc/{}/cgroup", session.process_id))
        .expect("read live harness cgroup");
    assert!(
        cgroup.contains("runroom-") && cgroup.contains(".scope"),
        "{cgroup}"
    );

    let mut controller = client
        .attach_rpc(id.to_owned())
        .expect("claim first controller");
    set_timeouts(&controller);
    assert!(fixture.list()[0].attached);
    let rejection = client
        .attach_rpc(id.to_owned())
        .expect_err("reject second controller");
    assert!(rejection.to_string().contains("controller"), "{rejection}");
    let first = exchange(&mut controller, 21, 1);
    assert_eq!(first["result"], 42);
    assert_eq!(first["pid"], session.process_id);
    assert_eq!(first["cwd"], fixture.repository.to_str().unwrap());

    controller
        .shutdown(Shutdown::Both)
        .expect("disconnect controller");
    drop(controller);
    let deadline = Instant::now() + WAIT_LIMIT;
    loop {
        let sessions = fixture.list();
        assert_eq!(sessions.len(), 1, "disconnect must not stop the harness");
        assert_eq!(sessions[0].id, id);
        assert_eq!(sessions[0].process_id, session.process_id);
        assert_eq!(sessions[0].instance_id.as_ref(), Some(instance_id));
        if !sessions[0].attached {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "controller claim was not released"
        );
        thread::sleep(POLL_INTERVAL);
    }

    let mut controller = client
        .attach_rpc(id.to_owned())
        .expect("reconnect controller");
    set_timeouts(&controller);
    let second = exchange(&mut controller, 37, 2);
    assert_eq!(second["result"], 74);
    assert_eq!(second["pid"], first["pid"], "reconnect must not respawn");
    assert_eq!(second["cwd"], first["cwd"]);
    send(&mut controller, &json!({"op": "exit", "code": 7}));
    let frame = receive(&mut controller, Instant::now() + WAIT_LIMIT);
    assert_eq!(frame.channel, RPC_EXIT, "exit must have its own channel");
    let code = i32::from_be_bytes(frame.payload.try_into().expect("four-byte exit status"));
    assert_eq!(code, 7);

    let deadline = Instant::now() + WAIT_LIMIT;
    loop {
        if fixture.list().is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "exited harness remains discoverable"
        );
        thread::sleep(POLL_INTERVAL);
    }
}

#[test]
fn no_rpc_overrides_configured_rpc_and_preserves_normal_stdio() {
    let fixture = Fixture::new(true);
    let output = fixture.launch(
        "import sys; print('ordinary stdout'); print('ordinary stderr', file=sys.stderr)",
        "--no-rpc",
    );
    assert_success("non-RPC launch", &output);
    assert_eq!(output.stdout, b"ordinary stdout\n");
    assert_eq!(output.stderr, b"ordinary stderr\n");
    assert!(
        fixture.list().is_empty(),
        "--no-rpc must not create an RPC room"
    );
}

#[test]
fn completed_harness_remains_attachable_for_startup_diagnostics() {
    let fixture = Fixture::new(false);
    let output = fixture.launch(
        "import sys; print('startup configuration rejected', file=sys.stderr, flush=True); sys.exit(17)",
        "--rpc",
    );
    assert_success("registered RPC launch", &output);
    let id = String::from_utf8(output.stdout).unwrap().trim().to_owned();
    let deadline = Instant::now() + WAIT_LIMIT;
    while !fixture.list().is_empty() {
        assert!(Instant::now() < deadline, "failed harness did not exit");
        thread::sleep(POLL_INTERVAL);
    }
    let output = run(fixture
        .command(env!("CARGO_BIN_EXE_runroom"))
        .args(["rpc-attach", &id, "--socket"])
        .arg(&fixture.socket)
        .stdin(Stdio::null()));
    assert_eq!(output.status.code(), Some(17));
    assert_eq!(output.stderr, b"startup configuration rejected\n");
}

#[test]
fn closing_harness_stdin_does_not_discard_final_output_or_exit_status() {
    let fixture = Fixture::new(false);
    let release = fixture.repository.join("release");
    let script = format!(
        "import os,sys,time\nos.close(0)\nprint('ready',flush=True)\nwhile not os.path.exists({:?}): time.sleep(0.01)\nprint('done',flush=True)\nsys.exit(23)\n",
        release.to_str().unwrap()
    );
    let output = fixture.launch(&script, "--rpc");
    assert_success("closed-stdin launch", &output);
    let id = String::from_utf8(output.stdout).unwrap().trim().to_owned();
    let mut stream = HostClient::new(&fixture.socket).attach_rpc(id).unwrap();
    set_timeouts(&stream);
    let deadline = Instant::now() + WAIT_LIMIT;
    let mut ready = Vec::new();
    while !ready.ends_with(b"\n") {
        let frame = receive(&mut stream, deadline);
        assert_eq!(frame.channel, RPC_STDOUT);
        ready.extend(frame.payload);
    }
    assert_eq!(ready, b"ready\n");
    send(&mut stream, &json!({"op": "input-after-close"}));
    stream
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    let error =
        read_rpc_frame(&mut stream).expect_err("output must remain attached while harness waits");
    assert!(matches!(
        error.kind(),
        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
    ));
    fs::write(release, "").unwrap();
    let deadline = Instant::now() + WAIT_LIMIT;
    let mut final_output = Vec::new();
    loop {
        let frame = receive(&mut stream, deadline);
        match frame.channel {
            RPC_STDOUT => final_output.extend(frame.payload),
            RPC_EXIT => {
                assert_eq!(i32::from_be_bytes(frame.payload.try_into().unwrap()), 23);
                break;
            }
            channel => panic!("unexpected final channel {channel}"),
        }
    }
    assert_eq!(final_output, b"done\n");
}

#[test]
fn daemon_death_stops_owned_worker_and_is_not_reported_as_clean_harness_exit() {
    let mut fixture = Fixture::new(false);
    let output = fixture.launch(HARNESS, "--rpc");
    assert_success("daemon-death launch", &output);
    let id = String::from_utf8(output.stdout).unwrap().trim().to_owned();
    let worker = fixture.list()[0].process_id;
    let child = fixture
        .command(env!("CARGO_BIN_EXE_runroom"))
        .args(["rpc-attach", &id, "--socket"])
        .arg(&fixture.socket)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut child = CommandGuard(Some(child));
    let deadline = Instant::now() + WAIT_LIMIT;
    while !fixture.list()[0].attached {
        assert!(Instant::now() < deadline, "attachment admission deadline");
        thread::sleep(POLL_INTERVAL);
    }
    let mut daemon = fixture.daemon.take().unwrap();
    daemon.kill().unwrap();
    daemon.wait().unwrap();
    while child.0.as_mut().unwrap().try_wait().unwrap().is_none() {
        assert!(
            Instant::now() < deadline,
            "attachment did not observe daemon death"
        );
        thread::sleep(POLL_INTERVAL);
    }
    let output = child.0.take().unwrap().wait_with_output().unwrap();
    assert!(
        !output.status.success(),
        "daemon loss must not fabricate a zero harness exit"
    );
    loop {
        let running = fs::read_to_string(format!("/proc/{worker}/stat")).is_ok_and(|stat| {
            stat.rsplit_once(") ")
                .is_some_and(|(_, rest)| !rest.starts_with('Z'))
        });
        if !running {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "daemon-owned worker survived daemon death"
        );
        thread::sleep(POLL_INTERVAL);
    }
}

fn set_timeouts(stream: &UnixStream) {
    stream.set_read_timeout(Some(WAIT_LIMIT)).unwrap();
    stream.set_write_timeout(Some(WAIT_LIMIT)).unwrap();
}

fn send(stream: &mut UnixStream, command: &Value) {
    let mut payload = serde_json::to_vec(command).unwrap();
    payload.push(b'\n');
    write_rpc_frame(stream, RPC_STDIN, &payload).expect("send harness command");
}

fn receive(stream: &mut UnixStream, deadline: Instant) -> RpcFrame {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .expect("RPC reply deadline");
    stream.set_read_timeout(Some(remaining)).unwrap();
    read_rpc_frame(stream).expect("read harness frame before deadline")
}

fn exchange(stream: &mut UnixStream, value: u32, count: u32) -> Value {
    send(stream, &json!({"op": "double", "value": value}));
    let deadline = Instant::now() + WAIT_LIMIT;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let diagnostic = format!("diagnostic-{count}\n");
    while !stdout.ends_with(b"\n") || stderr.len() < diagnostic.len() {
        let frame = receive(stream, deadline);
        match frame.channel {
            RPC_STDOUT => stdout.extend_from_slice(&frame.payload),
            RPC_STDERR => stderr.extend_from_slice(&frame.payload),
            channel => panic!("unexpected channel {channel} during command: {frame:?}"),
        }
    }
    assert_eq!(
        stderr,
        diagnostic.as_bytes(),
        "stderr must remain a separate stream"
    );
    let response: Value = serde_json::from_slice(&stdout).expect("stdout contains only JSON reply");
    assert_eq!(
        response["count"], count,
        "harness state must survive reconnect"
    );
    response
}

struct Fixture {
    root: PathBuf,
    repository: PathBuf,
    socket: PathBuf,
    config_home: PathBuf,
    daemon: Option<Child>,
    scopes: Option<SystemdScopeBackend>,
}

impl Fixture {
    fn new(configured_rpc: bool) -> Self {
        let nonce = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("runroom-rpc-{}-{nonce}", std::process::id()));
        let mut fixture = Self {
            repository: root.join("project"),
            socket: root.join("runtime/control.sock"),
            config_home: root.join("config"),
            root,
            daemon: None,
            scopes: None,
        };
        fs::create_dir_all(&fixture.repository).expect("create repository");
        for args in [
            vec!["init", "--quiet", "--initial-branch=main"],
            vec![
                "-c",
                "user.name=Runroom Test",
                "-c",
                "user.email=runroom@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "initial",
            ],
        ] {
            let output = run(fixture.command("git").args(args));
            assert_success("Git fixture setup", &output);
        }
        let config = fixture.config_home.join("runroom/config.toml");
        fs::create_dir_all(config.parent().unwrap()).expect("create config home");
        fs::write(config, format!(
            "[launcher]\nprofile = 'native'\n[launcher.base]\nrpc = {configured_rpc}\n[launcher.profiles.native]\nnetwork = 'host'\nharness_adapter = 'none'\n"
        )).expect("write isolated native profile");
        let state = fixture.root.join("state/instances.json");
        fs::create_dir_all(state.parent().unwrap()).expect("create private registry parent");
        fs::set_permissions(state.parent().unwrap(), fs::Permissions::from_mode(0o700))
            .expect("protect registry parent");
        fixture.scopes = Some(
            SystemdScopeBackend::connect(&state, &[])
                .expect("RPC integration tests require a running systemd user manager/session bus"),
        );
        let stderr = fs::File::create(fixture.root.join("daemon.stderr")).unwrap();
        fixture.daemon = Some(
            fixture
                .command(env!("CARGO_BIN_EXE_runroom"))
                .args(["daemon", "--socket"])
                .arg(&fixture.socket)
                .arg("--workspace-root")
                .arg(fixture.root.join("workspaces"))
                .arg("--herdr-socket")
                .arg(fixture.root.join("unavailable-herdr.sock"))
                .arg("--state-file")
                .arg(state)
                .stdout(Stdio::null())
                .stderr(stderr)
                .spawn()
                .expect("start daemon"),
        );
        let deadline = Instant::now() + WAIT_LIMIT;
        loop {
            if UnixStream::connect(&fixture.socket).is_ok() {
                break;
            }
            assert!(
                fixture
                    .daemon
                    .as_mut()
                    .unwrap()
                    .try_wait()
                    .unwrap()
                    .is_none(),
                "daemon exited: {}",
                fixture.daemon_stderr()
            );
            assert!(
                Instant::now() < deadline,
                "daemon socket deadline: {}",
                fixture.daemon_stderr()
            );
            thread::sleep(POLL_INTERVAL);
        }
        fixture
    }

    fn daemon_stderr(&self) -> String {
        fs::read_to_string(self.root.join("daemon.stderr")).unwrap_or_default()
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        for (name, _) in std::env::vars_os() {
            if name.as_encoded_bytes().starts_with(b"HERDR_") {
                command.env_remove(name);
            }
        }
        command
            .env("XDG_CONFIG_HOME", &self.config_home)
            .current_dir(&self.repository);
        command
    }

    fn launch(&self, script: &str, mode: &str) -> Output {
        run(self
            .command(env!("CARGO_BIN_EXE_runroom"))
            .args(["launcher", "--socket"])
            .arg(&self.socket)
            .arg(mode)
            .arg("--command")
            .arg(shell_words::join([PYTHON, "-c", script])))
    }

    fn list(&self) -> Vec<RpcSession> {
        let output = run(self
            .command(env!("CARGO_BIN_EXE_runroom"))
            .args(["rpc-list", "--json", "--socket"])
            .arg(&self.socket));
        assert_success("rpc-list --json", &output);
        serde_json::from_slice(&output.stdout).expect("decode public RPC session JSON")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Stop admission first, then remove every scope owned by this isolated
        // registry, including a worker whose launch failed before returning an ID.
        if let Some(mut daemon) = self.daemon.take() {
            let _ = daemon.kill();
            let _ = daemon.wait();
        }
        if let Some(scopes) = &self.scopes
            && let Ok(handles) = scopes.list_managed()
        {
            for handle in handles {
                let _ = scopes.stop(&handle, StopMode::Force);
            }
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct CommandGuard(Option<Child>);

impl Drop for CommandGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn run(command: &mut Command) -> Output {
    let mut child = CommandGuard(Some(
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start fixture command"),
    ));
    let deadline = Instant::now() + WAIT_LIMIT;
    loop {
        if child.0.as_mut().unwrap().try_wait().unwrap().is_some() {
            return child
                .0
                .take()
                .unwrap()
                .wait_with_output()
                .expect("collect fixture command");
        }
        assert!(
            Instant::now() < deadline,
            "fixture command timed out: {command:?}"
        );
        thread::sleep(POLL_INTERVAL);
    }
}

fn assert_success(role: &str, output: &Output) {
    assert!(output.status.success(), "{role} failed: {output:?}");
}
