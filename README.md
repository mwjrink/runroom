# RunRoom

Run an app in a sandbox using bubblewrap and systemd to restrict files. This is little more than a command wrapper with a coordination daemon.

## Philosophy

In general, runroom is intended to be fairly transparent. Is not noticeably slower. It just wraps the harness (and agent within) without altering it. It just adds some guardrails without running a full container.

## Usecase

Run agents/harnesses in a directory and give them read only access to other files. Limit their cpu cores (I set mine to the last physical cores to keep core 0-3 for ui responsiveness) & memory.

## Shared base and default profiles

`[launcher.base]` supplies shared settings to every runnable profile. It is abstract: `--profile base` is rejected, and the base is not a launch target during verification. Inheritance is one level; profiles do not inherit from other profiles.

```toml
runtime = "bubblewrap"

[launcher.base]
network = "none"
environment = ["TERM", "COLORTERM"]
set_environment = { PATH = "/usr/local/bin:/usr/bin:/bin:/cargo/bin" }
bind_mounts = [
  { source = "/usr", access = "ro" },
  { source = "/etc", access = "ro" },
  { source = "@workspace", destination = "/workspace", access = "rw" },
  { source = "~/.cargo/bin", destination = "/cargo/bin", access = "ro" },
]

[launcher.profiles.default]
command = "/bin/bash"

[launcher.profiles.omp]
command = "omp"
bind_mounts = [{ executable = "omp", access = "ro" }]
```

Selection precedence is `--profile` (short form `-p`), then `[launcher] profile`, then the runnable profile named `default`. Both launchers and `runroom root` accept `-p PROFILE`. The template selects Pi; the optional `default` profile opens Bash. Change `[launcher] profile` to select another default launch.

Profile entries override the base:

- Omitted scalars inherit; explicit values replace, including `false`.
- `environment` combines variable names across layers. `set_environment` merges by variable name, with the profile's value winning. Literal assignments take precedence over host passthrough of the same variable.
- `bind_mounts` merges by normalized destination; a profile mount replaces the base mount at the same destination, including its source, access mode, and `required` flag. Omitted path destinations use the expanded source path; executable mounts without a destination merge by executable name. A profile `@workspace` binding replaces the inherited workspace binding even when its destination differs; each layer may declare only one workspace binding.
- `devices` merges by device path or class.
- `port_forwards` merges by room port: the profile replaces the base mapping for that room port. An explicit `[]` clears inherited mappings.
- Explicit `[]` or `{}` clears that inherited collection. Omitting a collection retains it.
- Specifying `cpu_cores` or `cpu_count` replaces the inherited CPU selection. Supplying both remains invalid; CLI CPU flags replace the effective selection.

The template shares policy, environment, common mounts, and devices in the base; pi and OMP add only their agent-specific settings. Existing configurations without a base remain valid, but Bubblewrap profiles must now explicitly grant their runtime dependencies.

Bubblewrap does not implicitly expose the host's whole `/usr` or `/etc`. The template and example explicitly grant both read-only so usual system programs can find their installation files, shared libraries, and system configuration. Remove or replace these grants with narrower directories or files for stricter rooms; executable grants expose the executable, not all of its dependencies. `/usr`, `/etc`, and paths beneath them are ordinary bind destinations. The runtime still protects `/`, `/proc`, `/dev`, `/run`, and `/tmp` and their runtime-managed contents.

### Sandbox PATH

`environment = ["PATH"]` copies the host PATH literally; it does not translate host mount paths. Only directories visible inside the sandbox can supply executables. Prefer a sandbox-specific `set_environment.PATH`, including `/cargo/bin` for the directory mount above. Executable mounts automatically prepend `/opt/runroom/bin`; ordinary directory mounts do not.

`set_environment` does not evaluate shell expressions: `PATH = "$PATH:/cargo/bin"` is a literal string, not an append operation. A profile assignment of PATH replaces the entire base PATH value, just like any other environment variable.

Mounting `~/.cargo/bin` exposes those files, not their external dependencies. Rustup-managed commands such as Cargo also need their Rust toolchain files; the binaries directory alone is insufficient.

## Configuration stages

Launcher policy and host-derived values are separate:

1. `EffectiveLauncherConfig::merge` combines the selected profile/base settings and CLI overrides. `with_launch_mounts` adds parsed CLI grant declarations. This stage validates configuration syntax and policy without reading host environment values, looking up executables, checking source files, or discovering devices. Environment names, literal assignments, symbolic `~`/`@workspace` paths, optional mounts, and device selectors remain declarations.
2. `EffectiveLauncherConfig::resolve` consumes that policy and produces `ResolvedLauncherConfig`: current host environment values, expanded/canonical mount sources, executable locations, concrete device grants, an absolute control socket, and canonical CLI mount arguments for replay. A symbolic workspace destination captures the invoking directory's basename here, before contacting the daemon or selecting/creating a worktree.

The boundary is explicit in `src/main.rs::launcher_mode`, before `effective.resolve(...)`. Neither stage contacts the daemon or creates a workspace/scope. Workspace selection/support mounts and project-environment application remain in the existing later launch phases.

For example, `environment = ["PATH"]` is policy; today's host `PATH` value is resolution data. Changing that value does not change the effective configuration. A literal `set_environment.PATH` assignment is part of the effective policy.

Base/profile mount precedence is preserved when symbolic and absolute destinations resolve to the same host path. An optional overriding grant still suppresses its base grant when its source is absent. `verify --offline` performs both stages; it skips only the daemon handshake, not host validation.

### Resume configuration guard

New launches record a versioned SHA-256 fingerprint of the effective policy in their replay arguments. Restores compare it before host resolution or daemon/workspace operations. A matching fingerprint resumes without a prompt.

If the policy changed, Runroom warns and prints an editable normal `runroom --profile … --command '…'` command before offering **Resume anyway** or **Cancel**. Only `y` or `yes` proceeds; Enter, EOF, and other answers cancel. With non-interactive stdin or stderr, Runroom exits unsuccessfully after printing the command instead of waiting. Old replay arguments without a fingerprint also require confirmation. Runroom treats the entire harness command as opaque: it never interprets or removes harness resume selectors.

The hash covers runtime/network policy, effective port-forward mappings, mount and device declarations, mirrored environment names, literal assignments, project-environment/identity policy, resource limits, and the agent label. It excludes host-derived values (including the captured workspace directory name), the harness command/session reference, routing flags, socket, workspace name, verbosity, and launch-only mount grants already frozen into replay arguments. CLI overrides are applied before hashing, so replayed overrides still take precedence over changed file defaults.

This detects policy changes, not changes to executables, mounted contents, discovered devices, or mirrored environment values. Accepting a mismatch uses the current configuration and records its fingerprint for subsequent restores; it does not restore a configuration snapshot.

`runroom --help` ends with only the selected existing configuration file location, or `Configuration: none`. Selection uses `$XDG_CONFIG_HOME/runroom/config.toml`, falling back to `$HOME/.config/runroom/config.toml` when `XDG_CONFIG_HOME` is unset or invalid; help does not parse the file.

## Launch-only mounts

```sh
runroom --ro ../docs
runroom --read-only="../docs"
runroom -m "../docs@/docs:ro" --mount "../assets@/assets:rw"
```

`--ro` is an alias for `--read-only`. Both mount the host source read-only at `/BASENAME` inside the sandbox. From `/home/max/project`, `--ro ../docs` resolves the host source `/home/max/docs` and mounts it at `/docs`; the project itself is at `/workspace`. Use `-m "../docs@/reference:ro"` to force another destination.

Sources resolve against the invoking host directory before any workspace or Herdr pane change; quoted `~` paths expand using the host home. Shorthand destinations use the supplied source basename, even when its symlink resolves to a differently named target. Sources without a basename require an explicit destination. Explicit destinations must be absolute (or home-relative with `~`), normalized, and outside protected runtime paths. Mount paths must be UTF-8; destinations cannot contain `@`.

Repeat flags for multiple grants; semicolon-separated lists are not supported. Up to 128 launch grants augment the selected profile without modifying the config. Duplicate destinations, including sources with the same basename, are errors; choose distinct explicit destinations instead. These flags require the Bubblewrap runtime and survive Herdr pane routing.

Read-only denies writes through that mount, not through another writable alias of the same host files. Grants apply only to the new sandbox and its descendants; they do not update already-running instances. Live-session mount updates are a [future enhancement](ENHANCEMENTS.md#live-session-mount-updates).

## Current pane and directory

`runroom` runs in the current shell/pane by default, without creating a Herdr tab. Inside Herdr it retains the current pane identity and activity reporting; outside Herdr it runs locally.

By default, `runroom` uses the exact invoking directory, including Git subdirectories and directories outside Git. It never automatically selects the primary checkout or creates a random worktree.

Use `runroom --new-tab` to explicitly open a tab in the running default Herdr session. That session must already be running; Runroom does not start it or fall back to another terminal. This changes only terminal routing, not directory selection. RPC launches remain headless launch-and-return operations and do not create a tab.

Use `runroom --worktree NAME` to create or reuse a named managed Git worktree. Workspace selection is independent of terminal routing: this runs in the current shell/pane unless combined with `--new-tab`. The public TOML setting is `[launcher] worktree = "NAME"`; an explicit CLI `--worktree` takes precedence. Without either selection, launches use the exact invoking directory. The old `--here`, `--name`/`-n`, `--no-worktree`, and `--no-multiplex` flags are not supported.

`runroom resolve NAME` prints the absolute path of the existing worktree checked out on branch `NAME` in the current repository. It works from the primary checkout, another worktree, or a subdirectory, without a daemon or configuration file. It does not create a missing worktree or change your shell's directory. For example, `rr resolve modelrouter` prints the checkout location.

### Workspace mount destinations

Use the exact destination `/@workspace` to name the container mount after the invoking directory:

```toml
bind_mounts = [
  { source = "@workspace", destination = "/@workspace", access = "rw" },
]
```

Launching from `/home/max/code/brain2` mounts the selected checkout at `/brain2`, even if the daemon creates a worktree named `feature--<hash>`. Launching from `brain2/src` produces `/src`: naming uses the current directory, not Git repository or branch discovery. The harness cwd and Herdr launch descriptor use the same resolved destination.

The captured basename survives Herdr routing and cold resume, so restarting from a generated worktree does not rename the container mount. It is resolution context, separate from the declarative fingerprint; the editable recovery command retains it too. Only the exact `/@workspace` destination on an `@workspace` source is symbolic, not arbitrary string interpolation.

Explicit destinations such as `/runroom` or `/projectname` work with Herdr identity and remain unchanged for exact-directory launches. The default exact-directory mode uses a writable workspace mount. It supplies `/workspace` only when no workspace binding is declared; declared workspace bindings must specify a destination. Existing `/workspace` defaults are unchanged.

Invalid or non-UTF-8 basenames, launching from `/` without a frozen name, protected expanded destinations, and collisions with configured or CLI mounts fail clearly before a daemon launch request. A profile workspace binding replaces the base workspace binding by source identity rather than creating a second workspace mount.

## Networking

Select networking in a launcher profile:

```toml
[launcher.profiles.omp]
network = "private"
```

`runroom --network host|none|private` overrides the selected profile for that launch, including Herdr pane routing and cold resume.

| Mode | Host interfaces/listeners visible | Internet and LAN access |
| --- | --- | --- |
| `host` | Yes | Host routing and firewall apply |
| `none` | No | No external connectivity |
| `private` | No | IPv4 forwarding through the host |

`private` requires Bubblewrap, `slirp4netns` on the launcher's host `PATH`, and a usable `/dev/net/tun`. Each launch gets a separate network namespace with `lo` and `tap0`. No host bridge, interface, forwarding sysctl, or firewall rules are created. This is visibility isolation, not a host/LAN access restriction: host-loopback services are reachable through the virtual gateway `10.0.2.2`, while sandbox `127.0.0.1` remains sandbox-local. Forwarding follows the helper's host routing/firewall/VPN policy; application-specific VPN exclusions still matter. IPv6 forwarding is not enabled.

Private startup also needs `/usr/bin/sh` and its runtime dependencies inside the sandbox for the launch-confirmation check. The template's explicit `/usr` grant supplies them; narrower configurations must grant them themselves.

In private mode, the launcher supplies a generated `/etc/resolv.conf` for the private network's DNS. This is the sole implicit file exposed under `/etc`: DNS works without an `/etc` grant or alongside narrower grants. If you explicitly grant all of `/etc`, its other entries come from the granted source with the requested access mode, while the generated resolver configuration replaces its `resolv.conf` inside the sandbox without writing to the source.

Direct binds to `/etc/resolv.conf` are rejected in private mode because that path is runtime-owned. A whole `/etc` grant is reconstructed around it: existing granted entries/directories retain their bind permissions, while newly created top-level `/etc` files remain sandbox-local.

The launcher owns Bubblewrap's startup gate. It starts slirp, waits for readiness, registers any published ports, then authorizes and releases the harness; additional pre-start setup belongs before that release. A read-only launch confirmation prevents Bubblewrap's EOF-unblock behavior from executing the harness on setup failure. Setup is bounded to ten seconds, and missing/failed helpers never fall back to host networking. The launcher supervises both processes, preserves harness stdin and exit status, and stops the sandbox if its network helper exits.

Networking helpers live only for their launch; named shared networks are not supported. Strict public-internet-only `outbound` networking remains a [future enhancement](ENHANCEMENTS.md#strict-outbound-networking).

### Published ports

Expose a room's TCP service on a fixed host localhost port:

```sh
runroom --network private --publish 23001:3000
runroom --network private --publish 23001:3000 --publish 23002:8080
```

The format is `HOST_PORT:ROOM_PORT`, with both ports in `1..=65535`. Publishing requires the Bubblewrap runtime and `network = "private"`; `host` and `none` are rejected. Host listeners bind only to IPv4 `127.0.0.1`, not LAN interfaces. The service inside the room must listen on `0.0.0.0` or its `tap0` address (`10.0.2.100`), not only room-local `127.0.0.1`. For the first example, browse `http://localhost:23001`.

Profile or base defaults keep the inline table syntax:

```toml
[launcher.profiles.omp]
network = "private"
port_forwards = [
  { host_port = 23001, room_port = 3000 },
]
```

Precedence is base, then profile, then CLI, keyed by room port. A CLI mapping replaces the existing mapping for that room port or adds a new one. Repeating a room port in the same layer is an error; effective host ports must also be unique. An occupied or unavailable host port fails startup before the harness runs, without selecting another port. If any mapping fails, earlier registrations and the helper are cleaned up.

Mappings remain active only for that room's lifetime and are removed when its helper exits. They survive Herdr routing and conversation resume through explicit replay arguments. Saved mappings override matching current defaults; newly added current defaults still apply and trigger the configuration mismatch guard. Effective mappings participate in the fingerprint and appear in its editable recovery command. Existing rooms are not modified.

## Harness adapters

Harness behavior is selected independently of the profile name and Herdr label:

| `harness_adapter` | Behavior |
| --- | --- |
| `auto` (default) | Select Pi or OMP for that executable basename; otherwise use the generic adapter |
| `none` | Generic reporting and relaunch, without an injected companion |
| `pi` | Explicit Pi integration, including its companion and atomic worker |
| `omp` | Explicit OMP integration and companion; no atomic-worker implementation |

Set it in `launcher.base`, override it in a profile, or override either with `--harness-adapter`:

```toml
[launcher.profiles.controlled]
command = "controlled-harness"
harness_adapter = "none"
```

```sh
runroom --profile controlled --harness-adapter none
```

Unknown commands never receive an OMP companion implicitly. Explicit Pi/OMP selection supports renamed compatible executables; the command must support the chosen adapter's extension and argument conventions. Selecting an adapter does not change the executable or reporting label. The setting participates in configuration fingerprints and survives routing, relaunch, and editable recovery commands.

`runroom::harness::HarnessAdapter` owns harness matching, RPC command preparation, optional companions, reporting metadata validation, relaunch commands, root-command setup, and atomic-worker execution. Generic defaults preserve the command, omit companions, and append root arguments; adapters override only the capabilities they need. Pi's atomic worker lives under `src/harness/pi/atomic.rs`. Invoking an unsupported atomic worker returns an explicit error rather than pretending work completed.

`runroom root [--profile PROFILE] [--harness-adapter ADAPTER] -- ARGUMENTS...` starts project services and launches the selected profile, defaulting to the launcher's configured profile. Pi adds its `root:PROJECT` name; other adapters use generic argument forwarding. The internal `atomic-worker` command defaults to Pi and also accepts an explicit `--harness-adapter`.

## Managed harness RPC

Enable `rpc` per profile, or set a shared default in the abstract base. It defaults
to false; profile values replace the base value. CLI `--rpc` / `--no-rpc` override
both. The setting participates in policy fingerprints, relaunch, and editable
recovery commands.

```toml
[launcher.base]
rpc = false

[launcher.profiles.omp]
command = "omp"
rpc = true
```

```sh
runroom --profile omp
runroom rpc-list
runroom rpc-list --json
runroom rpc-attach RPC_SESSION_ID
# Select another daemon:
runroom rpc-list --socket /absolute/control.sock --json
runroom --profile omp --no-rpc
```

An RPC-enabled launch returns a stable RPC session ID after its daemon-owned
worker registers the prepared runtime. The daemon owns the harness's pipes;
the launching CLI and attached clients do not own its lifetime. RPC launches
do not create Herdr panes. Pi/OMP adapters select `--mode rpc`, rejecting a
conflicting explicit mode; generic/`none` adapters run the configured command
unchanged, which must implement its own stdin/stdout protocol. Runtime setup
and harness failures remain visible through stderr and the exit channel;
registration is not a harness-protocol readiness handshake.

`rpc-list --json` returns a JSON array of live registered sessions, including
`id`, `instance_id`, `profile`, resolved `adapter`, host `current_directory`,
`sandbox_directory`, `process_id` (the supervised host worker), `attached`, and
`exit_code`. Host and sandbox paths are deliberately separate, so external
clients do not mistake `/workspace` for a host checkout. Listing never launches
or imports another harness. An empty list is `[]`. Use the ordinary
`instance stop`, `freeze`, and `thaw` commands with `instance_id`.

`rpc-attach` forwards local stdin to harness stdin, harness stdout to local
stdout, and harness stderr to local stderr. It exits with the harness status.
Only one controller can attach at a time; competitors fail explicitly.
Disconnecting releases the controller without closing harness stdin or stopping
the room. Local stdin EOF does not close harness stdin. Freeze/thaw retains the
session; the daemon-side transport stays outside the frozen scope.
An exited session disappears from live discovery, but a known ID can still be
attached to drain pending diagnostics and receive its exit status. Completed,
unattached records may be evicted when the bounded session table fills.


Output is buffered up to 1 MiB per session. When detached or when a controller
cannot keep up, bounded buffering applies backpressure rather than dropping
output; a detached verbose harness can consequently pause until reattached.
Bytes already handed to a disconnected socket have ambiguous delivery. Runroom
does not replay commands, promise exactly-once delivery, or persist a transcript;
clients must use harness state/history APIs to resynchronize.

### RPC attachment protocol

The existing authenticated control socket uses wire revision **4**. Upgrade the
CLI and restart the daemon together. Only host clients can start, discover, or
attach sessions; managed rooms cannot control other rooms. Worker registration
also checks the owned worker PID and its managed instance.

Rust clients can use `HostClient::rpc(RpcRequest::List)` and
`HostClient::attach_rpc(id)`. After the usual handshake, a control request with
`type: "rpc"` and `request: { operation: "attach", id: "..." }` claims a session.
Read the successful control response before switching that same socket to
attachment frames. Each frame is one channel byte, a big-endian `u32` payload
length, then that many payload bytes; the maximum payload is 65,536 bytes.
Channel 0 carries stdin toward the harness; channels 1 and 2 carry stdout and
stderr back; channel 3 carries a four-byte signed big-endian exit status
(`128 + signal` for signal termination). Pipe chunks are not necessarily complete
JSON messages. Public frame helpers live in `runroom::process::rpc`.

Sessions are in-memory and tied to this daemon's lifetime. Daemon restart,
crash, or PC reboot does not preserve the RPC stream. This does not attach to an
ordinary TUI launched without managed RPC or implement a Unix-socket harness adapter.

### Paseo integration

The [Paseo plugin](integrations/paseo/README.md) adds **Attach Runroom rooms**:
select existing Pi/OMP RPC rooms with checkboxes and open them as native Paseo
agents, including their existing conversation history. Execution stays in the
same room; the plugin never starts a replacement harness. Installation,
daemon selection, lifecycle behavior, and supported operations are documented
in the integration directory.


## Generic activity reporting

Every Bubblewrap launch receives a read-only `/runtime/launch.json`, including generic/stateless harnesses and launches without Herdr. Its `harness_adapter` identifies the selected adapter; `herdr` is present only when attached. The optional `activity_socket` is the reporting endpoint.

The profile must explicitly mount the daemon's activity directory read-only, for example `{ source = "/run/user/1000/runroom/activity", destination = "/runtime/runroom", access = "ro" }` when that is the control socket's sibling activity directory. Runroom derives the sandbox socket path from that grant; it does not expose the host Herdr control socket or modify host agent settings/extensions.

Your controlled harness can report directly, with no Pi/OMP dependency. Open the Unix socket, send one version-2 frame, read the acknowledgement, and close:

| Bytes | Value |
| --- | --- |
| 0–3 | `RRA\0` |
| 4 | Protocol version `2` |
| 5 | State: `0` working, `1` blocked, `2` idle |
| 6–7 | UTF-8 JSON body length, unsigned 16-bit big-endian |
| 8 onward | JSON object, for example `{"message":"Serving requests"}` |

The body is limited to 16,384 bytes. `message` is optional, limited to 4,096 UTF-8 bytes, and cannot contain control characters. Omit it to send state alone; `{}` is a valid body.

The daemon attributes the report through Unix peer credentials and its managed process scope; reporters supply no instance ID or reporting label. A single zero acknowledgement byte means the local activity update was persisted, **not** that Herdr received it. Invalid or unauthorized reports close without a success acknowledgement. Reports work without Herdr; attached Herdr publication failures are logged even without verbose mode and do not reject already-persisted activity.

The optional `session` body field retains its version-2 name but contains adapter-owned metadata, not a core Pi/OMP enum. Stateless apps should omit it. Generic metadata can use `{"arguments":["--document","example"]}` to replace only the saved foreground arguments, never the executable or outer Runroom options. Arguments must be strings without NUL, at most 512 arguments and 8,192 UTF-8 bytes in total. Pi/OMP adapters validate their own `{agent, reference}` metadata. State-only updates retain previously reported metadata.

Pi/OMP companions report root interactive activity, questions, completion, failures, and conversation references; OMP additionally reports approvals. Nested/non-interactive sessions do not claim the pane. Their extensions use stable named paths, leaving projected host extensions visible and sibling settings/authentication/session directories under the configured persistence policy.

## Instance JSON output

Add `--json` after `instance list`, `instance get`, or `instance stop` to print full instance records, including the original `replay_arguments` array. Diagnostics stay on stderr. Workspace paths are strings when valid UTF-8 and byte arrays otherwise.

- `list --limit 100 --json` returns an array in instance ID order. Pass `--after LAST_ID` for the next page; stop when the array is empty.
- `get INSTANCE_ID --json` returns a record or `null` if the ID is missing. Daemon and connection errors still exit nonzero.
- `stop INSTANCE_ID --mode force --json` returns the resulting record. It can still be `stopping`; poll `get` if you need to wait for a terminal state.

## Instance suspension

```sh
runroom instance list
runroom instance freeze INSTANCE_ID
runroom instance thaw INSTANCE_ID
runroom instance get INSTANCE_ID
```

Use `runroom instance --socket /absolute/control.sock freeze INSTANCE_ID` to select another daemon. Run these controls from the host or another process outside the target room: freezing your own room also pauses the calling CLI/harness, so it cannot thaw itself.

Freeze/thaw uses the existing scope's systemd `FreezeUnit`/`ThawUnit` operations and the cgroup-v2 freezer, not PID enumeration or `SIGSTOP`. It targets every process contained by that scope, including descendants and launcher-owned helpers. The Runroom daemon and external services such as project Docker containers are outside the scope and remain running. No harness adapter or configuration change is required.

`InstanceRecord.freezer_state` is separate from lifecycle and application activity: `thawed`, `freezing`, `frozen`, or `thawing`. Instance CLI output appends it after the existing ID, lifecycle, profile, project, and path fields. List/get refresh it from systemd; daemon restart reconciles a live room's actual state, including changes made with `systemctl --user freeze/thaw`. Freezing does not fabricate an idle/blocked activity report or release workspace retirement protection.

Freeze/thaw succeeds only after observing the requested state. Repeating either operation on a running instance is safe. Stopping, exited, failed, and unknown instances are rejected; unsupported systemd/kernel freezer operations fail explicitly, with no signal-based fallback. Waiting is bounded; a timeout does not cancel a kernel freeze already in progress. Inspect the room with `get`, or request `thaw` to release it. Unrelated rooms' activity and state requests do not wait on the pending freeze.

Graceful and forced `instance stop` remain available while frozen: [systemd automatically thaws a unit before executing a stop job](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html#freeze%20PATTERN%E2%80%A6). If an ancestor cgroup remains frozen, thawing only the room cannot resume its processes; the operation fails rather than claiming completion.

This is an in-memory execution pause, not checkpoint/restore. Memory, open files, and sockets remain allocated; clocks, external connection timeouts, and already-submitted kernel/device work do not pause with the room. A PC restart does not preserve frozen processes.

Host library callers can use `HostClient::freeze_instance` and `thaw_instance`; the typed daemon operations are `FreezeInstance`/`ThawInstance`. The control protocol currently uses wire revision 4; upgrade the CLI and restart the daemon together. The harness activity protocol remains version 2.

## Herdr relaunch

On launch, Runroom records the resolved control socket, profile, adapter selection, RPC mode, reporting label, command, network mode, published ports, CPU selection, CLI mount grants, workspace destination context, and verbosity. Every Herdr-attached launch registers a durable Herdr `resume_argv` immediately, without requiring a companion or conversation report. Managed RPC workers are headless and do not attach to Herdr panes.

After a Herdr restart or reboot, Herdr restores the pane's host working directory and executes `runroom --restore-args …`. This starts a **new command/process** in the current terminal with no routing or worktree selector, re-entering the saved directory without creating another worktree or tab, even when the initial launch used `--worktree NAME` or `--new-tab`. Durable replay omits `--new-tab` and never routes into another tab. Generic/stateless harnesses relaunch their original command unchanged unless they supplied replacement arguments. Pi/OMP adapters may replace conversation selectors with their reported reference: Pi uses `--session`; OMP uses `--resume=`.

The hidden `launcher --resume TOKEN` command is only a one-time handoff into a newly routed pane. It requires the original daemon and its in-memory token; it is not a durable restore command. If that daemon is gone, start the original launch again rather than reusing the handoff token. Durable pane restores use `--restore-args`.

Herdr's agent label defaults to the foreground executable's basename: profile `coding` running `omp` reports `omp`, not `coding`. This trusted label comes from the daemon-owned launch record, never from an activity reporter. An optional profile/base `herdr_agent` overrides it without changing the command or selected profile:

```toml
[launcher.profiles.coding]
command = "omp"
# Optional; omit to report "omp" and preserve stock Herdr relaunch compatibility.
herdr_agent = "rr:omp"
```

**Warning:** unmodified Herdr can discard the custom relaunch command when it detects a recognized agent whose canonical label differs from `herdr_agent`. For example, `rr:omp` conflicts with detected `omp`. Keep the command-based default for transparent integration; no Herdr patch is required. Replay still contains `--profile coding`, independently of the displayed agent label.

Requirements and limits:

- Herdr's `[session] resume_agents_on_restore = true` must be enabled (its default). Runroom and its daemon must be available when Herdr restores.
- Persist and remount conversation files at the same sandbox path if a Pi/OMP relaunch should reopen them. Stateless apps do not need this.
- Configuration is reloaded, not snapshotted. The fingerprint guard detects changed effective policy, prints an editable normal launch command, and asks whether to proceed or cancel. Non-interactive mismatches fail clearly.
- Herdr's custom relaunch command limit is 8,192 bytes, including encoded replay. Oversized replay is rejected, not truncated.

After upgrading, restart the daemon and launch fresh sandboxes: restarting the daemon alone does not replace extensions already mounted inside running sandboxes. Already-open instances without recorded launch arguments cannot be retroactively reconstructed.

