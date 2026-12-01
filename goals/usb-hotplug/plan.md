# Stable USB endpoints and live hotplug

## Approach

The daemon selects USB devices by identity and maintains each room's device mounts. The launcher owns the existing Bubblewrap startup barrier and releases the harness only after device registration and initial reconciliation succeed. Short-lived helper processes perform namespace operations; the multithreaded daemon never calls `setns` itself.

Expose the selected real USB node at both `/dev/kindle` (the configured stable endpoint) and its current `/dev/bus/usb/BBB/DDD` path. Provide only the selected device's generic USB sysfs metadata where discovery needs it. Do not grant the whole USB device directory or introduce broad sysfs access.

This is ordinary device access, not a connection-preserving proxy. Applications must reopen after reconnect; existing handles and interrupted transactions are not migrated.

The authoritative requirements are [facts.md](facts.md). This plan changes no production code until execution is requested.

## Evidence and boundaries

- `src/config.rs:687–722` currently supports only path/class selectors, both required by default. `EffectiveLauncherConfig::resolve` discovers static devices at `src/config.rs:1151`; USB identity must instead remain a declaration passed to the daemon.
- `src/backend/runtime.rs:210–232,395–415` creates private `/dev` and static device binds. Static grants currently also expose several read-only sysfs trees. Preserve that existing behavior; USB-only grants must not trigger those broad trees.
- `src/process/network.rs:41–103,106–139` already implements the launcher-owned `--info-fd`/`--block-fd` barrier, confirmation check, bounded setup, and supervision. It currently runs only for private networking (`src/process/launcher.rs:541–549`). Reuse it rather than implementing a second gate.
- `src/process/daemon.rs:1054–1157` registers the launcher PID in a managed systemd scope before Bubblewrap starts. Add a second authenticated registration for the actual sandbox namespace; preparation alone cannot identify it.
- `src/process/daemon.rs:279–314` and `src/process/registry.rs:282–309` already reconcile durable registrations against systemd scopes on daemon startup. Extend that path for USB recovery.
- The disposable normal-user probe passed on this host: `/dev/kindle` transitioned absent → real `/dev/null` → absent → real `/dev/zero` in a running Bubblewrap namespace, with host mounts unchanged. See [namespace-probe-result.json](namespace-probe-result.json) for exact output and limitations.
- The successful mechanism prepares a detached mount with `open_tree` in an owned user/mount namespace, transfers its FD with `SCM_RIGHTS`, then uses `NS_GET_USERNS`, `setns`, and `move_mount` in a separate helper. Entering the foreground process's user namespace directly failed; it is not necessarily the mount namespace's owner.
- [libusb's Linux udev implementation](https://github.com/libusb/libusb/blob/master/libusb/os/linux_udev.c) enumerates USB sysfs devices and listens to udev netlink events. Fixed nodes alone do not establish discovery compatibility. Actual USB/MTP behavior and selected-sysfs projection are not yet proven.
- `Cargo.toml:29–30` forbids unsafe Rust in the core package. Preserve that constraint; isolate any missing syscall bindings behind a small safe API rather than relaxing it globally.

## User-facing declarations

Keep the existing inline TOML style:

```toml
[launcher.base]
devices = [
  { class = "nvidia" },
  { usb = { vendor_id = "1949", product_id = "9981", serial = "DEVICE_SERIAL" }, destination = "/dev/kindle" },
]
```

The IDs above are examples, not a discovered identity. Vendor/product are four-digit hexadecimal values; serial is optional and matched exactly. USB grants default to `required = false`; adding `required = true` requires presence at initial startup, not permanent connectivity. Path/class defaults stay unchanged.

Repeatable CLI form:

```sh
runroom --usb '1949:9981:DEVICE_SERIAL@/dev/kindle' -c 'your-command'
runroom --usb '1949:9981@/dev/kindle:required' -c 'your-command'
```

Use `VID:PID[:SERIAL]@/dev/NAME[:required]`. Parse the first two identity fields and the final `@` deliberately, so serials containing `:` are not accidentally split. Initially restrict stable endpoints to a non-reserved direct child of `/dev`; reject traversal, symlinks, `/dev` itself, standard device names, and collisions with other grants.

USB inheritance/overrides key on the stable destination: a profile replaces the base grant for that endpoint, and a CLI grant replaces the effective grant there. Repeated destinations within one layer are errors. Existing collection-clear and path/class merge rules remain unchanged. Multiple aliases selecting the same physical node share one conventional USB-path mount within that room.

## Ordered implementation

### 1. Prove the complete USB discovery path first

**Systems:** disposable Bubblewrap/helper probe, Linux USB sysfs, libusb, real Kindle/MTP client.

- Repeat the proven detached-mount mechanism with a selected USB node and both sandbox device paths.
- Determine the minimal generic selected-device sysfs projection needed for fresh libusb/MTP discovery: the selected device's real sysfs directory and conventional USB index entry, read-only. Do not hardcode Kindle dependencies or bind all of `/sys` or `/dev/bus/usb`.
- Exercise both USB-only rooms and rooms already exposing sysfs through existing path/class grants; avoid creating entries inside a host-backed sysfs tree.
- Check `network = "host"`, `"none"`, and `"private"`. Do not assume host udev notifications reach isolated network namespaces. The committed guarantee is that new discovery/opens work after reconciliation; uninterrupted libusb hotplug callbacks are not promised.
- If fresh MTP discovery cannot work under the accepted access boundaries, stop here and bring the concrete conflict back for a decision. Do not silently broaden grants or implement an event proxy.

**Check:** in the actual room, discover the selected Kindle, perform an MTP listing/read, unplug, observe both device paths unavailable, reconnect at the changed address, and repeat discovery/read using the same stable endpoint. Capture inside/outside device metadata and visible USB nodes. Report unavailable physical-device prerequisites explicitly; character-device probes do not substitute for this check.

### 2. Add declarative USB policy and replay

**Files:** `src/config.rs`, `src/model/launch.rs`, `src/model/mod.rs`, `src/main.rs`; existing config/CLI tests.

- Add a USB selector and a typed USB grant containing vendor/product, optional serial, stable destination, and requiredness. Validate syntax and duplicate/reserved destinations without touching host devices during effective-policy construction.
- Split static device resolution from live USB grants. `ResolvedLauncherConfig`/`RuntimePolicy` carry USB declarations; no discovery-time bus address becomes policy.
- Implement the TOML/CLI forms and endpoint-keyed merging above. Reject USB grants with native runtime explicitly.
- Include stable USB policy in the versioned effective fingerprint. Preserve USB declarations and CLI overrides through canonical replay, editable recovery commands, and Herdr handoffs, following existing replay precedence. Do not serialize a transient node path or resolved attachment into resume arguments or hashes.
- Extend protected-destination validation across static and live grants, including the generated conventional USB paths.

**Check:** focused config/CLI tests cover omitted/default/explicit requiredness, VID/PID normalization, optional/exact serial matching, endpoint replacement, collection clearing, invalid/reserved/duplicate endpoints, native rejection, and replay round trips. Assert fingerprints do not change when only the attachment bus/dev number changes, but do change when an unoverridden USB declaration changes.

### 3. Implement isolated namespace mount operations

**Files:** new `src/process/device_helper.rs`; Linux syscall wrapper dependency or a small local `crates/runroom-device-ns` package if existing safe bindings lack the required namespace ioctl; `Cargo.toml`/lockfile and internal helper dispatch in `src/main.rs`.

- Implement only bounded attach/remove operations using the demonstrated two-process detached-mount transfer. The source preparer and target helper inherit explicitly selected FDs; helpers never receive an arbitrary shell command.
- Preserve core `unsafe_code = "forbid"`. Use safe existing wrappers where available; isolate any unavoidable raw ioctl/FD ownership code in the small Linux-only wrapper package with a safe, narrowly audited interface.
- Pin and validate the namespace, its actual owning user namespace, sandbox root, source node, and destinations. Verify real character-node identity and attachment generation before publishing; never target the daemon/host mount namespace.
- Resolve destinations relative to the sandbox root with no symlink traversal. Fail on malicious replacements rather than following them. Create only manager-owned placeholders/directories; detach and remove only this registration's mounts and entries.
- Attach both aliases and the selected sysfs projection validated in step 1. Roll back partial updates on failure; deduplicate conventional paths shared by multiple grants.
- Preserve inode ownership, modes, ACLs, and host permission checks. No `mknod`, `chmod`, `chown`, root escalation, or setuid helper.
- Bound helper lifetime and output; close inherited FDs and cancel helpers on room teardown. Unsupported namespace/syscall conditions produce an actionable error, including for initially absent optional devices.

**Check:** Linux runtime tests use a live Bubblewrap process and real `/dev/null`/`/dev/zero` mounts to verify exact new-open behavior, node identity, removal/replacement, malicious destination rejection, rollback, and unchanged host endpoints. Compare host/sandbox access and metadata/ACLs; a controlled denied-device fixture is required to prove denial preservation. If the environment cannot provide it, document that prerequisite rather than count a skipped denial check as proof.

### 4. Register USB namespaces before releasing the harness

**Files:** `src/process/launcher.rs`, refactored generic startup supervisor from `src/process/network.rs`, `src/process/mod.rs`, `src/backend/runtime.rs`, `src/model/launch.rs`, `src/protocol.rs`, `src/transport.rs`, `src/process/daemon.rs`.

- Extract the existing startup barrier/supervision into one reusable launcher-owned path. Use it for private networking and for any USB-enabled Bubblewrap launch; retain direct execution for unaffected launches.
- Create safe empty USB destination/index parents in the sandbox. Keep unrelated runtime dependency grants explicit; the existing confirmation shell requirement also applies when this barrier is used for USB.
- Carry bounded USB declarations in launch preparation. Add a typed namespace-registration operation and acknowledgement, with an exact control-wire revision bump; leave the harness activity protocol unchanged.
- Authenticate registration with socket peer credentials: the peer must be the recorded launch supervisor. Verify the reported Bubblewrap PID belongs to that instance's scope and pin its process/namespace identity. Do not expose a generic host mount API or trust a payload PID alone.
- Before acknowledging, the daemon establishes monitoring, enumerates/reconciles initial attachments, and persists recoverable registration metadata. An absent optional device is acceptable; an absent required device, ambiguous identity, unsupported mechanism, or setup error prevents initial harness execution.
- The launcher waits for both network setup (if requested) and USB acknowledgement before authorizing/releasing the existing gate. Preserve the confirmation check: Bubblewrap treats pipe EOF as release, not cancellation.

**Check:** actual launcher/daemon scenarios prove the harness cannot run early or on setup failure, optional-absent rooms start, required-absent rooms do not, and host/none/private networking all retain their behavior. Exercise terminal stdin, exit status, launcher cancellation, and private port publishing with the shared supervisor.

### 5. Add daemon-owned monitoring, recovery, and cleanup

**Files:** new `src/backend/usb.rs` and `src/process/devices.rs`; `src/backend/mod.rs`, `src/process/daemon.rs`, `src/process/registry.rs`, `src/model/instance.rs`, `src/backend/scope.rs`, `src/transport.rs`, instance CLI rendering.

- Use a host udev monitor filtered to USB-device events and a fresh sysfs/udev enumeration. Prefer the established safe `udev` crate over hand-parsing the udev wire format. Subscribe before enumeration; reconcile events against current inventory rather than trust event ordering.
- Maintain in-memory per-room grants, current attachment generations, desired mount sets, and availability/error state. Zero matches means absent; multiple matches means ambiguity and no selected endpoint. Revalidate source identity around attachment; remove superseded conventional paths.
- Serialize updates per room, not through the global instance-registry lock. Bound work, coalesce repeated events into reconciliation, and rescan after detected event loss. Surface absent/present/ambiguous/error status and concise diagnostics through instance inspection, without turning hardware absence into a stopped room.
- Persist selectors and recoverable sandbox identity (boot/process-start/namespace identity), not trusted-looking availability snapshots. Keep an advisory journal of manager-owned mount IDs/destinations and pending operations solely for safe cleanup after a crash; transient addresses in that journal are never identity, policy, hashes, or replay data. Persist intent before applying mount changes, then commit their verified result.
- On daemon restart, validate the live owned scope, recover its registered namespace from verified live processes, inspect journaled mounts against actual mount identity, enumerate USB anew, and rebuild desired mounts. Never target a recycled PID or remove an unrelated/static mount merely because its path looks like a USB address.
- Track scope/process lifecycle outside the room and discard registrations when the managed scope exits. Close namespace/source FDs and terminate pending helpers. Reconcile again after any teardown/event race; do not keep namespaces alive through leaked references.
- Keep daemon monitoring and helpers outside the frozen room's cgroup. Hotplug reconciliation must complete while the room is frozen; thaw requires no special harness cooperation.

**Check:** deterministic reconciliation tests cover zero/one/multiple matches, exact serial, permission failures, repeated/reordered events, loss/rescan, attach-during-registration, unplug-during-attach, shared aliases, unrelated-device isolation, and teardown races. End-to-end daemon/Bubblewrap tests verify live reconnect, two independently granted rooms, daemon restart with an address change, stale PID rejection, frozen-room updates followed by thaw, and cleanup after normal/forced exit. Test event-source injection stays confined to test fixtures; production still uses udev.

### 6. Verify the complete feature and document it

**Files:** `tests/daemon_launcher.rs` and focused new device-runtime tests, `README.md`, existing config template/example locations discovered during implementation, `ENHANCEMENTS.md` if its live-mount note needs qualification.

- Keep permanent tests for behavior/security boundaries, not implementation text or wiring. Reuse the existing isolated daemon, systemd-scope, and Bubblewrap fixture conventions.
- Run focused checks after integration, then once run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test --all-targets`. If a wrapper is a separate package, include its checks explicitly.
- Perform a real CLI smoke with the stateless/generic shell profile and actual USB endpoint, then the real Kindle/MTP reconnect scenario from step 1. Exercise daemon restart and freeze/reconnect/thaw on the integrated implementation.
- Document syntax, default optional behavior, host permissions, application reopen requirements, status diagnostics, kernel/Bubblewrap/user-namespace requirements, and unchanged path/class behavior. Add a commented optional USB example; never grant a real user's Kindle by default or change the inline TOML style.
- Remove disposable probes after capturing evidence. Report unsupported or unavailable checks precisely; do not declare complete without the accepted end-to-end USB/MTP check.

## Accepted-fact verification coverage

| Fact ID | Concrete verification |
| --- | --- |
| `usb-selector`, `optional-default` | Config/CLI behavior plus optional/required launch scenarios |
| `stable-endpoint`, `disconnect` | Live mount replacement/removal and reconnect with new-open behavior |
| `bounded-access` | Matching/ambiguity tests, two-room and unrelated-node visibility checks |
| `permissions` | Real bind identity/metadata/ACL comparison and controlled host-denial check |
| `daemon-owner` | Actual daemon-driven updates; host namespace unchanged; helper timeout/cancellation |
| `recovery` | Daemon restart, re-enumeration, stale PID rejection, and exit cleanup |
| `freeze` | Freeze → reconnect/update → thaw → correct attachment |
| `replay` | Inheritance/CLI precedence, fingerprints, handoff and relaunch behavior |
| `compatibility` | Existing static grant scenarios and explicit native-mode rejection |
| `privilege` | Normal-user runtime path plus unsupported-feature diagnostics, no fallback |
| `normal-discovery` | Manual real Kindle/libusb/MTP discovery, transaction, and reconnect |
| `no-scope-expansion` | Review that only declared USB nodes/selected metadata were added |

## Risks and explicit limits

- **Largest unproven piece: USB discovery.** The live character-device mount mechanism is proven; selected-device sysfs projection, actual MTP permissions, and isolated-network discovery are not. Step 1 is an implementation gate, not a promise that the probe already covered USB.
- **Kernel/environment dependence:** normal-user namespace entry, detached mount APIs, `/proc` access, and source device permissions may be restricted on other hosts. Fail clearly; discuss a privileged fallback only if the demonstrated approach proves insufficient.
- **Asynchronous reconciliation:** device changes become visible after daemon processing, not atomically at physical unplug. While the daemon is down, live updates are unavailable; restart must remove stale mounts before trusting attachment state. This is not hardware authentication or a guarantee against device-number reuse during an unmonitored interval.
- **Namespace scope:** updates target the registered Bubblewrap mount namespace. Independently cloned nested mount namespaces are not automatically updated; this goal does not introduce propagation or nested-namespace management.
- **Host permission changes:** original nodes/ACLs remain authoritative. An attached but inaccessible device produces a clear diagnostic, not permission repair.
- **Missing test prerequisites:** a real Kindle/MTP client and controlled denied-device access fixture may require the user's host. Explicitly track those checks; do not replace them with simulated successful USB transactions.
- **Existing broad static-device sysfs exposure remains unchanged.** General sysfs hardening is a separate goal. USB-only support must not use that existing exposure as a shortcut.
