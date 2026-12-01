# Facts

- Config and repeatable CLI grants can select a USB device by vendor/product and optional serial, and assign a fixed sandbox endpoint such as /dev/kindle.
- After a matching device reconnects at a different USB bus/device address, new opens of the same configured endpoint reach that device without editing config or restarting the room.
- USB grants are optional by default: a room may start with the device absent and exposes it when it attaches; required = true instead prevents initial launch while the device is absent.
- Disconnecting a selected device makes its endpoint unavailable but leaves the room running; already-open handles and interrupted operations are not preserved or automatically retried.
- Only devices matching a room's declared USB grants are exposed; zero matches means unavailable, and multiple matches for a single endpoint cause an explicit ambiguity error rather than arbitrary selection.
- Selected devices are also exposed at their current conventional /dev/bus/usb paths so libusb/MTP discovery works alongside the stable endpoint; disconnect/reconnect is checked with the real Kindle and an MTP client.
- Hotplug uses binds of the real device nodes without changing their ownership, permissions, or ACLs, and does not bypass the caller's host device-access permissions.
- The daemon owns device monitoring and per-room reconciliation; namespace operations run in bounded, isolated helpers rather than changing the multithreaded daemon's namespaces.
- A daemon restart re-enumerates USB devices and safely reconciles live rooms' endpoints; room exit removes its hotplug registrations and helper resources.
- USB tracking remains active outside frozen rooms, and a thawed room observes the latest selected attachment rather than stale device mounts.
- Base/profile inheritance, CLI overrides, policy fingerprints, and relaunch preserve the USB identity and stable endpoint, not a transient /dev/bus/usb address.
- Existing path and class grants retain their current behavior, including required-by-default; USB hotplug is a Bubblewrap capability and is not silently emulated in native mode.
- The planned implementation uses the demonstrated normal-user namespace mechanism; privileged fallback is deferred, and an unsupported host produces an explicit diagnostic rather than automatic escalation or a non-working grant.
- This goal does not add device-specific dependency lists, new broad sysfs grants, discovery mode, device-sharing exclusivity, physical-device authentication, or general sysfs hardening.
