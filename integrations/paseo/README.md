# Runroom for Paseo

Attach existing Runroom Pi/OMP RPC rooms as native Paseo agents. The plugin does not start replacement harnesses or move execution outside the room.

## Install

Requires Linux Runroom with managed RPC/control wire revision 4, Paseo 0.13.x, and a Paseo daemon running as the user who owns the Runroom daemon. The plugin runs on the **Paseo daemon machine**, not the phone/browser.

From the Runroom repository root:

```sh
paseo plugin install "$PWD/integrations/paseo"
paseo plugin ls
```

Paseo compiles the TypeScript and supplies its runtime modules; installation does not require building this plugin or installing its development dependencies. Keep this directory available at the installed path.

Plugins are trusted, unsandboxed code. This plugin can launch the host Runroom CLI and attach to its rooms. If plugins are globally disabled, explicitly enable them in Paseo's configuration (`pluginsEnabled: true`) and run `paseo reload`. Installation here does not change your existing Paseo configuration automatically.

The Paseo daemon must find `runroom` on its `PATH`. To select another executable or Runroom daemon, set these in the **Paseo daemon's environment**, then restart it:

```sh
RUNROOM_BIN=/absolute/path/to/runroom
RUNROOM_SOCKET=/absolute/path/to/runroom/control.sock
```

Both are optional. Without `RUNROOM_SOCKET`, the CLI uses its normal socket/config lookup. One installation discovers one Runroom daemon; it does not scan remote machines.

After changing plugin source:

```sh
paseo plugin reload runroom
```

## Use

Enable managed RPC in the selected Runroom profile or with the CLI:

```toml
[launcher.profiles.omp]
rpc = true
```

```sh
runroom --profile omp --rpc
runroom rpc-list --json
```

An RPC-enabled launch prints its `rpc-...` ID and returns to the shell; this is the headless session running under the daemon, not an interactive TUI. A base-level `rpc = true` is inherited by every profile unless overridden. Use `--no-rpc` for an interactive launch, including when overriding the command:

```sh
runroom --profile omp --no-rpc -c "omp --resume SESSION_ID"
```

In Paseo, click **Attach Runroom rooms** in the sidebar or Command Center. Check the rooms you want and click **Attach selected**. Each becomes a native agent; the first successfully attached agent opens automatically when the batch succeeds. Existing conversation history is loaded before attachment is reported successful.

The chooser includes every listed RPC room, with its adapter, profile, host/sandbox directories, process identity, and availability. Unsupported adapters and occupied rooms remain visible but cannot be selected. Already-imported rooms link to their existing agent instead of creating duplicates. Archived records must be restored using Paseo's native Unarchive action.

The host directory determines the Paseo workspace. The sandbox directory is separate metadata, never substituted for a host path. This avoids the `/workspace` import failure for sandboxed conversations.

## Behavior and limits

- Pi and OMP RPC protocols are supported: conversation text/reasoning, streaming, tool activity, prompts, images, interruption, steering, model/thinking configuration, and supported extension questions/approvals. Custom interactive extension UIs are not rendered; unsupported requests fail explicitly.
- The plugin attaches to the running process. It cannot attach to an ordinary TUI room, manufacture a missing room after a Runroom restart, or interpret an arbitrary harness protocol.
- OMP attachments negotiate RPC protocol v2 before requesting state, history, or models. This supports chunked responses larger than the protocol-v1 1 MiB limit, including when reconnecting to an existing process. OMP must accept v2; reassembled responses remain bounded to 64 MiB.
- One RPC controller owns a room at a time. Another CLI/client cannot take it over while Paseo holds that attachment.
- Closing a browser or phone does not stop the harness; the Paseo daemon may keep its attachment open. Detaching the agent, disabling the plugin, or stopping Paseo releases the controller without closing harness stdin or stopping Runroom.
- Reopening a persisted agent attaches to the same room and reloads its history. Commands are not automatically resent after disconnection. An interrupted request may already have executed; inspect harness state before retrying.
- Runroom daemon restart/reboot ends its RPC sessions. Paseo persistence stores room identity, not a replacement launch command.
- Existing room configuration remains authoritative. Paseo's launch-only environment, system prompt, and MCP settings are not injected into an already-running harness. The initial **Keep room model** selection means attach without changing its model.
- Provider-native archive, forks/reverts, structured output schemas, and arbitrary commands are not advertised. Native Paseo record archiving is separate from stopping the room.

## Development

```sh
cd integrations/paseo
npm ci
npm run typecheck
npm test
```

The tests cover response correlation, snapshot/event ordering, streamed history, post-registration replay, reconnect identities, chunked OMP frames, tool transitions, permission decisions, and unsupported operations. Live verification additionally requires actual Runroom/Paseo daemons and installed Pi/OMP harnesses.
