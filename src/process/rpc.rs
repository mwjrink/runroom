//! Daemon-owned harness processes and bounded, exclusive stdio attachments.
//!
//! Output is queued until handed to a controller. Once the bounded queue is
//! full, pipe backpressure pauses the harness rather than discarding RPC bytes.
//! Neither a controller disconnect nor a launcher exit closes harness stdin.

use std::collections::{BTreeMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use nix::fcntl::{FcntlArg, OFlag, fcntl};
use nix::poll::{PollFd, PollFlags, PollTimeout, poll};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use serde::{Deserialize, Serialize};

use crate::harness::HarnessAdapterKind;

/// Attachment frames preserve byte streams, not harness-specific RPC messages.
pub const RPC_STDIN: u8 = 0;
pub const RPC_STDOUT: u8 = 1;
pub const RPC_STDERR: u8 = 2;
/// A four-byte, big-endian signed exit code (128 + signal for signal exits).
pub const RPC_EXIT: u8 = 3;
pub const MAX_RPC_FRAME_BYTES: usize = 64 * 1024;
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const READ_CHUNK_BYTES: usize = 16 * 1024;
const MAX_SESSIONS: usize = 128;
const POLL_INTERVAL: Duration = Duration::from_millis(50);
const STOP_GRACE: Duration = Duration::from_secs(2);

/// Host-side identity supplied by the daemon, never by an attached controller.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct RpcSessionMetadata {
    pub id: String,
    pub current_directory: PathBuf,
    pub profile: String,
    pub adapter: HarnessAdapterKind,
}

/// Discoverable process state. IDs remain unchanged across controller reconnects.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RpcSession {
    pub id: String,
    pub current_directory: PathBuf,
    pub instance_id: Option<String>,
    pub sandbox_directory: Option<PathBuf>,
    pub profile: String,
    pub adapter: HarnessAdapterKind,
    pub process_id: u32,
    pub attached: bool,
    pub exit_code: Option<i32>,
}

#[derive(Default)]
pub(crate) struct RpcManager {
    sessions: Mutex<BTreeMap<String, Arc<Session>>>,
    stopped: AtomicBool,
}

struct Session {
    state: Mutex<SessionState>,
    changed: Condvar,
    stdin: Mutex<ChildStdin>,
    stop: AtomicBool,
    reaper: Mutex<Option<JoinHandle<()>>>,
}

struct SessionState {
    metadata: RpcSessionMetadata,
    process_id: u32,
    instance_id: Option<String>,
    sandbox_directory: Option<PathBuf>,
    ready: bool,
    exit_code: Option<i32>,
    failure: Option<String>,
    controller: Option<Arc<Controller>>,
    output: VecDeque<RpcFrame>,
    output_bytes: usize,
    open_outputs: usize,
}

struct Controller {
    stopped: AtomicBool,
    socket: Mutex<Option<UnixStream>>,
}

/// An admitted controller. Send the control-protocol success response before
/// calling `bridge`; dropping an unused admission releases its exclusive claim.
pub(crate) struct RpcAttachment {
    session: Arc<Session>,
    controller: Arc<Controller>,
    handed_off: bool,
}

#[derive(Debug)]
pub struct RpcFrame {
    pub channel: u8,
    pub payload: Vec<u8>,
}

impl RpcManager {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Spawn a fixed, daemon-constructed launcher worker. The caller controls
    /// its executable, frozen arguments, cwd, and environment; requests must not
    /// be passed through as arbitrary host commands.
    pub fn start(&self, metadata: RpcSessionMetadata, command: Command) -> io::Result<RpcSession> {
        let mut sessions = lock(&self.sessions)?;
        if self.stopped.load(Ordering::Acquire) {
            return Err(io::Error::other("RPC manager is shutting down"));
        }
        if metadata.id.is_empty() || sessions.contains_key(&metadata.id) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "RPC session ID is empty or already registered",
            ));
        }
        if sessions.len() >= MAX_SESSIONS {
            // Completed, disconnected sessions may be forgotten; running or
            // attached sessions are never evicted to make room for a launch.
            sessions.retain(|_, session| {
                let keep = session.state.lock().map_or(true, |state| {
                    state.exit_code.is_none() || state.controller.is_some()
                });
                if !keep {
                    session.request_stop();
                }
                keep
            });
            if sessions.len() >= MAX_SESSIONS {
                return Err(io::Error::other("RPC session limit reached"));
            }
        }
        // Linux parent-death signals track the thread that creates a child,
        // not merely its process. The spawning thread must therefore remain
        // alive for the complete worker lifetime, not just this request.
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let reaper = thread::Builder::new()
            .name("rpc-reaper".into())
            .spawn(move || {
                spawn_and_reap(metadata, command, &sender);
            })?;
        let session = match receiver.recv() {
            Ok(Ok(session)) => session,
            Ok(Err(error)) => {
                let _ = reaper.join();
                return Err(error);
            }
            Err(_) => {
                let _ = reaper.join();
                return Err(io::Error::other(
                    "RPC spawning thread exited before initialization",
                ));
            }
        };
        let snapshot = match session.snapshot() {
            Ok(snapshot) => snapshot,
            Err(error) => {
                session.request_stop();
                let _ = reaper.join();
                return Err(error);
            }
        };
        // Registration takes this same map lock, so a fast worker cannot race
        // its daemon-owned process registration.
        sessions.insert(snapshot.id.clone(), Arc::clone(&session));
        *lock(&session.reaper)? = Some(reaper);
        Ok(snapshot)
    }

    /// Accept readiness only from the exact launcher process this daemon owns.
    pub fn register(
        &self,
        id: &str,
        worker_pid: u32,
        current_directory: PathBuf,
        instance_id: String,
        sandbox_directory: PathBuf,
    ) -> io::Result<RpcSession> {
        let session = self.session(id)?;
        let mut state = lock(&session.state)?;
        if state.process_id != worker_pid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "RPC registration is not from the owned launcher worker",
            ));
        }
        if state.ready || state.exit_code.is_some() || session.stop.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "RPC worker is already registered or stopped",
            ));
        }
        state.metadata.current_directory = current_directory;
        state.instance_id = Some(instance_id);
        state.sandbox_directory = Some(sandbox_directory);
        state.ready = true;
        let snapshot = state.snapshot();
        session.changed.notify_all();
        Ok(snapshot)
    }

    /// Wait without retaining the manager map lock or occupying an attachment.
    pub fn wait_ready(&self, id: &str, timeout: Duration) -> io::Result<RpcSession> {
        let session = self.session(id)?;
        let deadline = Instant::now() + timeout;
        let mut state = lock(&session.state)?;
        loop {
            if state.ready {
                return Ok(state.snapshot());
            }
            if state.exit_code.is_some() || session.stop.load(Ordering::Acquire) {
                return Err(io::Error::other(state.failure.clone().unwrap_or_else(
                    || {
                        format!(
                            "RPC worker exited before becoming ready (status {:?})",
                            state.exit_code
                        )
                    },
                )));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "RPC worker did not become ready",
                ));
            }
            state = session
                .changed
                .wait_timeout(state, remaining)
                .map_err(|_| poisoned())?
                .0;
        }
    }

    pub fn list(&self) -> io::Result<Vec<RpcSession>> {
        let sessions = lock(&self.sessions)?;
        let mut live = Vec::with_capacity(sessions.len());
        for session in sessions.values() {
            let state = lock(&session.state)?;
            if state.ready && state.exit_code.is_none() && !session.stop.load(Ordering::Acquire) {
                live.push(state.snapshot());
            }
        }
        Ok(live)
    }

    pub fn claim(&self, id: &str) -> io::Result<RpcAttachment> {
        let session = self.session(id)?;
        let mut state = lock(&session.state)?;
        if !state.ready || session.stop.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "RPC session is not ready",
            ));
        }
        if state.controller.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "RPC session already has a controller",
            ));
        }
        let controller = Arc::new(Controller {
            stopped: AtomicBool::new(false),
            socket: Mutex::new(None),
        });
        state.controller = Some(Arc::clone(&controller));
        drop(state);
        Ok(RpcAttachment {
            session,
            controller,
            handed_off: false,
        })
    }

    pub fn stop(&self, id: &str) -> io::Result<()> {
        self.session(id)?.request_stop();
        Ok(())
    }

    /// Stop every process group, release blocked attachments, and reap workers.
    /// Call before joining control workers during daemon shutdown.
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        let sessions: Vec<_> = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        for session in &sessions {
            session.request_stop();
        }
        for session in sessions {
            if let Some(reaper) = session
                .reaper
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                let _ = reaper.join();
            }
        }
    }

    fn session(&self, id: &str) -> io::Result<Arc<Session>> {
        lock(&self.sessions)?
            .get(id)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "unknown RPC session"))
    }
}

impl Drop for RpcManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl SessionState {
    fn snapshot(&self) -> RpcSession {
        RpcSession {
            id: self.metadata.id.clone(),
            current_directory: self.metadata.current_directory.clone(),
            instance_id: self.instance_id.clone(),
            sandbox_directory: self.sandbox_directory.clone(),
            profile: self.metadata.profile.clone(),
            adapter: self.metadata.adapter,
            process_id: self.process_id,
            attached: self.controller.is_some(),
            exit_code: self.exit_code,
        }
    }
}

impl Session {
    fn snapshot(&self) -> io::Result<RpcSession> {
        Ok(lock(&self.state)?.snapshot())
    }

    fn request_stop(&self) {
        self.stop.store(true, Ordering::Release);
        if let Ok(state) = self.state.lock()
            && let Some(controller) = &state.controller
        {
            controller.disconnect();
        }
        self.changed.notify_all();
    }
}

impl Controller {
    fn disconnect(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(socket) = self.socket.lock()
            && let Some(socket) = socket.as_ref()
        {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

impl RpcAttachment {
    /// Return the claimed session, including a concurrent process exit.
    ///
    /// # Errors
    /// Returns an error if session state is unavailable.
    pub fn snapshot(&self) -> io::Result<RpcSession> {
        Ok(lock(&self.session.state)?.snapshot())
    }

    /// Begin the duplex bridge and return immediately, freeing the control
    /// request worker. Each admitted session has only one reader and writer.
    pub fn bridge(mut self, stream: UnixStream) -> io::Result<()> {
        stream.set_read_timeout(None)?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        let input = stream.try_clone()?;
        *lock(&self.controller.socket)? = Some(stream.try_clone()?);
        let session = Arc::clone(&self.session);
        let controller = Arc::clone(&self.controller);
        thread::Builder::new()
            .name("rpc-output".into())
            .spawn(move || {
                let _ = bridge_output(&session, &controller, stream);
                release(&session, &controller);
            })?;
        let session = Arc::clone(&self.session);
        let controller = Arc::clone(&self.controller);
        thread::Builder::new()
            .name("rpc-input".into())
            .spawn(move || {
                let _ = bridge_input(&session, &controller, input);
                release(&session, &controller);
            })?;
        self.handed_off = true;
        Ok(())
    }
}

impl Drop for RpcAttachment {
    fn drop(&mut self) {
        if !self.handed_off {
            release(&self.session, &self.controller);
        }
    }
}

fn release(session: &Session, controller: &Arc<Controller>) {
    // Closing both directions first ensures the old stdin writer exits before
    // a new controller may write. The stdin mutex also serializes reconnects.
    controller.disconnect();
    if let Ok(mut state) = session.state.lock()
        && state
            .controller
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, controller))
    {
        state.controller = None;
    }
    session.changed.notify_all();
}

fn spawn_output_reader<R: Read + Send + 'static>(
    session: Arc<Session>,
    mut reader: R,
    channel: u8,
) -> io::Result<()> {
    thread::Builder::new()
        .name("rpc-pipe".into())
        .spawn(move || {
            let mut buffer = [0; READ_CHUNK_BYTES];
            loop {
                let count = match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => count,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                };
                let Ok(mut state) = session.state.lock() else {
                    return;
                };
                while state.output_bytes + count > MAX_OUTPUT_BYTES
                    && !session.stop.load(Ordering::Acquire)
                {
                    let Ok(next) = session.changed.wait(state) else {
                        return;
                    };
                    state = next;
                }
                if session.stop.load(Ordering::Acquire) {
                    break;
                }
                state.output.push_back(RpcFrame {
                    channel,
                    payload: buffer[..count].to_vec(),
                });
                state.output_bytes += count;
                session.changed.notify_all();
            }
            if let Ok(mut state) = session.state.lock() {
                state.open_outputs -= 1;
                session.changed.notify_all();
            }
        })
        .map(|_| ())
}

fn bridge_input(
    session: &Session,
    controller: &Controller,
    mut stream: UnixStream,
) -> io::Result<()> {
    let mut stdin_closed = false;
    loop {
        let frame = read_rpc_frame(&mut stream)?;
        if frame.channel != RPC_STDIN {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "controller sent a non-stdin RPC frame",
            ));
        }
        if stdin_closed {
            continue;
        }
        let mut stdin = lock(&session.stdin)?;
        let mut bytes = frame.payload.as_slice();
        while !bytes.is_empty() {
            if controller.stopped.load(Ordering::Acquire) || session.stop.load(Ordering::Acquire) {
                return Ok(());
            }
            match stdin.write(bytes) {
                Ok(0) => {
                    stdin_closed = true;
                    break;
                }
                Ok(count) => bytes = &bytes[count..],
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    let mut descriptors = [PollFd::new(stdin.as_fd(), PollFlags::POLLOUT)];
                    poll(&mut descriptors, PollTimeout::from(50_u16)).map_err(io::Error::from)?;
                }
                Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
                    // Keep the output side alive until stderr/stdout and the
                    // exit status drain, even if the worker closed input first.
                    stdin_closed = true;
                    break;
                }
                Err(error) => return Err(error),
            }
        }
    }
}

fn bridge_output(
    session: &Session,
    controller: &Controller,
    mut stream: UnixStream,
) -> io::Result<()> {
    loop {
        let mut state = lock(&session.state)?;
        while state.output.is_empty()
            && (state.exit_code.is_none() || state.open_outputs != 0)
            && !controller.stopped.load(Ordering::Acquire)
            && !session.stop.load(Ordering::Acquire)
        {
            state = session.changed.wait(state).map_err(|_| poisoned())?;
        }
        if controller.stopped.load(Ordering::Acquire) || session.stop.load(Ordering::Acquire) {
            return Ok(());
        }
        if let Some(frame) = state.output.pop_front() {
            state.output_bytes -= frame.payload.len();
            session.changed.notify_all();
            drop(state);
            // Once a frame is handed to the socket its delivery is ambiguous on
            // disconnect, exactly as with a directly connected harness pipe.
            write_rpc_frame(&mut stream, frame.channel, &frame.payload)?;
        } else if let Some(code) = state.exit_code {
            drop(state);
            write_rpc_frame(&mut stream, RPC_EXIT, &code.to_be_bytes())?;
            return Ok(());
        }
    }
}

fn spawn_and_reap(
    metadata: RpcSessionMetadata,
    mut command: Command,
    sender: &std::sync::mpsc::SyncSender<io::Result<Arc<Session>>>,
) {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = sender.send(Err(error));
            return;
        }
    };
    let stdin = child.stdin.take().expect("piped worker stdin");
    // Controller writes must remain cancellable while the harness is not
    // reading, without allowing a disconnected writer to retain its claim.
    if let Err(error) = set_nonblocking(&stdin) {
        terminate(&mut child);
        let _ = sender.send(Err(error));
        return;
    }
    let stdout = child.stdout.take().expect("piped worker stdout");
    let stderr = child.stderr.take().expect("piped worker stderr");
    let session = Arc::new(Session {
        state: Mutex::new(SessionState {
            metadata,
            process_id: child.id(),
            instance_id: None,
            sandbox_directory: None,
            ready: false,
            exit_code: None,
            failure: None,
            controller: None,
            output: VecDeque::new(),
            output_bytes: 0,
            open_outputs: 2,
        }),
        changed: Condvar::new(),
        stdin: Mutex::new(stdin),
        stop: AtomicBool::new(false),
        reaper: Mutex::new(None),
    });
    let readers = spawn_output_reader(Arc::clone(&session), stdout, RPC_STDOUT)
        .and_then(|()| spawn_output_reader(Arc::clone(&session), stderr, RPC_STDERR));
    if let Err(error) = readers {
        session.request_stop();
        terminate(&mut child);
        let _ = sender.send(Err(error));
        return;
    }
    if sender.send(Ok(Arc::clone(&session))).is_err() {
        session.request_stop();
        terminate(&mut child);
        return;
    }
    // This is the thread that spawned the worker. Stay alive until its exit so
    // the worker's PR_SET_PDEATHSIG follows daemon death, not request completion.
    reap(&session, child);
}

fn reap(session: &Session, mut child: Child) {
    let result = loop {
        if session.stop.load(Ordering::Acquire) {
            terminate(&mut child);
            break child.wait();
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                // Reap abandoned group members as well as the launcher. The
                // group ID is still the just-observed owned process ID here.
                if let Ok(pid) = i32::try_from(child.id()) {
                    let _ = killpg(Pid::from_raw(pid), Signal::SIGKILL);
                }
                break Ok(status);
            }
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(error) => {
                terminate(&mut child);
                break Err(error);
            }
        }
    };
    if let Ok(mut state) = session.state.lock() {
        match result {
            Ok(status) => {
                state.exit_code = Some(
                    status
                        .code()
                        .unwrap_or_else(|| 128 + status.signal().unwrap_or(1)),
                );
            }
            Err(error) => {
                state.exit_code = Some(-1);
                state.failure = Some(error.to_string());
            }
        }
        session.changed.notify_all();
    }
}

fn terminate(child: &mut Child) {
    let Ok(pid) = i32::try_from(child.id()) else {
        let _ = child.kill();
        let _ = child.wait();
        return;
    };
    let group = Pid::from_raw(pid);
    let _ = killpg(group, Signal::SIGTERM);
    let deadline = Instant::now() + STOP_GRACE;
    // Wait through the grace period even when the group leader exits first:
    // sandbox descendants may still own pipes or networking helpers.
    while Instant::now() < deadline {
        thread::sleep(POLL_INTERVAL);
    }
    let _ = killpg(group, Signal::SIGKILL);
    let _ = child.kill();
    let _ = child.wait();
}

fn set_nonblocking(file: &impl AsFd) -> io::Result<()> {
    let flags = OFlag::from_bits_truncate(fcntl(file, FcntlArg::F_GETFL)?);
    fcntl(file, FcntlArg::F_SETFL(flags | OFlag::O_NONBLOCK))?;
    Ok(())
}

/// Read one bounded attachment frame: channel byte, big-endian u32 length, data.
///
/// # Errors
/// Returns I/O errors, truncated frames, or payloads exceeding the frame limit.
pub fn read_rpc_frame(reader: &mut impl Read) -> io::Result<RpcFrame> {
    let mut header = [0; 5];
    reader.read_exact(&mut header)?;
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if length > MAX_RPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "RPC attachment frame exceeds limit",
        ));
    }
    let mut payload = vec![0; length];
    reader.read_exact(&mut payload)?;
    Ok(RpcFrame {
        channel: header[0],
        payload,
    })
}

/// Write one attachment frame without changing harness payload bytes.
///
/// # Errors
/// Returns I/O errors or a payload exceeding the frame limit.
pub fn write_rpc_frame(writer: &mut impl Write, channel: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_RPC_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "RPC attachment frame exceeds limit",
        ));
    }
    let length = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "RPC frame length exceeds u32"))?;
    let mut header = [0; 5];
    header[0] = channel;
    header[1..].copy_from_slice(&length.to_be_bytes());
    writer.write_all(&header)?;
    writer.write_all(payload)?;
    writer.flush()
}

fn lock<T>(mutex: &Mutex<T>) -> io::Result<MutexGuard<'_, T>> {
    mutex.lock().map_err(|_| poisoned())
}

fn poisoned() -> io::Error {
    io::Error::other("RPC session state lock poisoned")
}
