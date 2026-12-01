import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  attachRoomsRpc,
  listRoomsRpc,
  type AttachResult,
  type ListedRoom,
} from "../shared/rpc";

const styles = StyleSheet.create({
  screen: { flex: 1, padding: 24, gap: 16 },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
  },
  button: {
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  room: { borderWidth: 1, borderRadius: 8, padding: 14, gap: 8 },
  choice: { flexDirection: "row", alignItems: "center", gap: 12 },
  details: { flex: 1, gap: 4 },
  title: { fontWeight: "600", fontSize: 16 },
  hint: { fontSize: 13 },
});

export function RunroomRooms({
  theme,
  navigation,
  host,
  params,
}: PluginScreenProps) {
  const listRooms = useRpc(listRoomsRpc);
  const attachRooms = useRpc(attachRoomsRpc);
  const [open, setOpen] = useState(true);
  const [rooms, setRooms] = useState<ListedRoom[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [results, setResults] = useState<Map<string, AttachResult>>(
    () => new Map(),
  );
  const [refreshing, setRefreshing] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const mounted = useRef(true);
  const busy = useRef(false);
  const colors = theme.colors;
  const foreground = { color: colors.foreground };
  const muted = { color: colors.foregroundMuted };
  const button = [styles.button, { borderColor: colors.border }];

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current += 1;
    };
  }, []);

  const refresh = useCallback(async () => {
    const current = ++request.current;
    setRefreshing(true);
    setError(null);
    try {
      const response = await listRooms({});
      if (!mounted.current || current !== request.current) return;
      setRooms(response.rooms);
      setSelected(
        (previous) =>
          new Set(
            response.rooms
              .filter(
                (room) =>
                  previous.has(room.id) &&
                  room.available &&
                  !room.importedAgentId &&
                  !room.importing,
              )
              .map((room) => room.id),
          ),
      );
    } catch (failure) {
      if (mounted.current && current === request.current) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (mounted.current && current === request.current) setRefreshing(false);
    }
  }, [listRooms]);

  useEffect(() => {
    setOpen(true);
    void refresh();
  }, [params.open, refresh]);

  const openAgent = useCallback(
    (agentId: string) => {
      if (!navigation) return;
      setOpen(false);
      navigation.openAgent({ agentId, serverId: host.id });
    },
    [navigation, host.id],
  );

  const attachSelected = useCallback(async () => {
    if (busy.current || selected.size === 0) return;
    busy.current = true;
    const roomIds = [...selected];
    setAttaching(true);
    setError(null);
    setResults((previous) => {
      const next = new Map(previous);
      for (const id of roomIds) next.delete(id);
      return next;
    });
    try {
      const response = await attachRooms({ roomIds });
      if (!mounted.current) return;
      setResults(
        (previous) =>
          new Map([
            ...previous,
            ...response.results.map(
              (result) => [result.roomId, result] as const,
            ),
          ]),
      );
      const attached = new Map(
        response.results
          .filter((result) => result.agentId !== null)
          .map((result) => [result.roomId, result.agentId] as const),
      );
      setRooms((previous) =>
        previous.map((room) =>
          attached.has(room.id)
            ? { ...room, importedAgentId: attached.get(room.id) ?? null }
            : room,
        ),
      );
      setSelected(
        (previous) => new Set([...previous].filter((id) => !attached.has(id))),
      );
      await refresh();
      const first = response.results.find((result) => result.agentId !== null);
      if (
        mounted.current &&
        first?.agentId &&
        response.results.every((result) => result.status !== "error")
      ) {
        openAgent(first.agentId);
      }
    } catch (failure) {
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      busy.current = false;
      if (mounted.current) setAttaching(false);
    }
  }, [selected, attachRooms, refresh, openAgent]);

  return (
    <View style={[styles.screen, { backgroundColor: colors.surface0 }]}>
      <Text style={[styles.title, foreground]}>Runroom rooms</Text>
      <Text style={muted}>
        Attach existing Pi and OMP RPC rooms as native Paseo agents. No new
        harness is launched.
      </Text>
      <Pressable
        accessibilityRole="button"
        style={button}
        onPress={() => {
          setOpen(true);
          void refresh();
        }}
      >
        <Text style={foreground}>Choose Runroom rooms</Text>
      </Pressable>
      <Modal title="Attach Runroom rooms" open={open} onOpenChange={setOpen}>
        <Modal.Content style={{ backgroundColor: colors.surface1 }}>
          <Text style={muted}>
            All rooms on {host.label}. Host directories determine Paseo
            workspaces; sandbox paths are shown separately. Closing this chooser
            does not stop any room.
          </Text>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: refreshing || attaching }}
              disabled={refreshing || attaching}
              style={button}
              onPress={() => {
                void refresh();
              }}
            >
              <Text style={foreground}>
                {refreshing ? "Refreshing…" : "Refresh"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{
                disabled: refreshing || attaching || selected.size === 0,
              }}
              disabled={refreshing || attaching || selected.size === 0}
              style={[
                ...button,
                {
                  opacity:
                    refreshing || attaching || selected.size === 0 ? 0.5 : 1,
                },
              ]}
              onPress={() => {
                void attachSelected();
              }}
            >
              <Text style={foreground}>
                {attaching
                  ? "Attaching…"
                  : `Attach selected (${selected.size})`}
              </Text>
            </Pressable>
            {(refreshing || attaching) && (
              <ActivityIndicator color={colors.accent} />
            )}
          </View>
          {error && (
            <Text
              accessibilityRole="alert"
              selectable
              style={{ color: colors.statusDanger }}
            >
              {error}
            </Text>
          )}
          {!refreshing && rooms.length === 0 && !error && (
            <Text style={muted}>
              No Runroom RPC rooms are listed. Refresh after starting a room in
              Runroom.
            </Text>
          )}
          {rooms.map((room) => {
            const result = results.get(room.id);
            const agentId = room.importedAgentId ?? result?.agentId;
            const disabled =
              attaching ||
              refreshing ||
              !!agentId ||
              !room.available ||
              room.importing;
            const checked = selected.has(room.id);
            return (
              <View
                key={room.id}
                style={[
                  styles.room,
                  { borderColor: checked ? colors.accent : colors.border },
                ]}
              >
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={`${room.profile}, ${room.id}`}
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  style={styles.choice}
                  onPress={() =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (next.has(room.id)) next.delete(room.id);
                      else next.add(room.id);
                      return next;
                    })
                  }
                >
                  <Icon
                    name={checked ? "SquareCheck" : "Square"}
                    size={22}
                    color={disabled ? colors.foregroundMuted : colors.accent}
                  />
                  <View style={styles.details}>
                    <Text selectable style={[styles.title, foreground]}>
                      {room.profile} · {room.id}
                    </Text>
                    <Text selectable style={muted}>
                      Adapter: {room.adapter} · PID: {room.process_id ?? "—"} ·
                      instance: {room.instance_id ?? "—"}
                    </Text>
                  </View>
                </Pressable>
                <Text selectable style={foreground}>
                  Host cwd: {room.current_directory}
                </Text>
                <Text selectable style={muted}>
                  Sandbox cwd: {room.sandbox_directory ?? "Not sandboxed"}
                </Text>
                <Text
                  style={{
                    color: agentId
                      ? colors.statusSuccess
                      : !room.available || room.attached
                        ? colors.statusWarning
                        : colors.foregroundMuted,
                  }}
                >
                  {agentId
                    ? room.importedArchived
                      ? "Already imported into Paseo (archived)"
                      : "Already imported into Paseo"
                    : room.importing
                      ? "Busy: attaching to Paseo"
                      : room.attached
                        ? "Busy: another RPC client is attached"
                        : room.available
                          ? "Available to attach"
                          : "Unavailable"}
                  {room.exit_code !== null
                    ? ` · exited (${room.exit_code})`
                    : ""}
                </Text>
                {!agentId && room.reason && (
                  <Text selectable style={muted}>
                    {room.reason}
                  </Text>
                )}
                {agentId && room.importedArchived && (
                  <Text style={muted}>
                    Restore this existing agent with Paseo's native Unarchive
                    action before attaching again. No duplicate agent will be
                    created.
                  </Text>
                )}
                {result?.error && (
                  <Text
                    accessibilityRole="alert"
                    selectable
                    style={{ color: colors.statusDanger }}
                  >
                    {result.error}
                  </Text>
                )}
                {agentId && navigation && (
                  <Pressable
                    accessibilityRole="button"
                    style={button}
                    onPress={() => openAgent(agentId)}
                  >
                    <Text style={foreground}>Open Paseo agent</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
          {[...results.values()]
            .filter(
              (result) =>
                result.error &&
                !rooms.some((room) => room.id === result.roomId),
            )
            .map((result) => (
              <Text
                key={result.roomId}
                accessibilityRole="alert"
                selectable
                style={{ color: colors.statusDanger }}
              >
                {result.roomId}: {result.error}
              </Text>
            ))}
          <Text style={[styles.hint, muted]}>
            Launch-only Paseo settings such as system prompts, MCP servers, and
            environment overrides are not applied to an already-running room.
          </Text>
          <Text style={[styles.hint, muted]}>
            Closing a Paseo attachment disconnects its RPC client only. Runroom
            retains ownership of the harness and room.
          </Text>
        </Modal.Content>
      </Modal>
    </View>
  );
}
