import { createHash } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  createProvider,
  roomAvailability,
  synchronizeRoom,
} from "./server/provider";
import { listRooms, type Room } from "./server/runroom";
import {
  attachRoomsRpc,
  listRoomsRpc,
  roomPersistenceSchema,
  type AttachResult,
} from "./shared/rpc";

const roomLabel = "runroom.room-id";

function persistedRoomId(agent: PaseoAgent): string | undefined {
  if (agent.provider !== "runroom") return undefined;
  const label = agent.labels[roomLabel];
  if (label) return label;
  const parsed = roomPersistenceSchema.safeParse(
    agent.persistence?.metadata?.pluginProviderPersistence,
  );
  return parsed.success ? parsed.data.data.roomId : undefined;
}

async function importedRooms(
  paseo: PaseoApi,
): Promise<Map<string, { id: string; archived: boolean }>> {
  const imported = new Map<string, { id: string; archived: boolean }>();
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({
      includeBackground: true,
      filter: { includeArchived: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of page.entries) {
      const roomId = persistedRoomId(agent);
      if (roomId && (!imported.has(roomId) || !agent.archivedAt)) {
        imported.set(roomId, { id: agent.id, archived: !!agent.archivedAt });
      }
    }
    cursor = page.pageInfo.hasMore
      ? (page.pageInfo.nextCursor ?? undefined)
      : undefined;
  } while (cursor);
  return imported;
}

function agentIdForRoom(roomId: string): string {
  const hash = createHash("sha256").update(`runroom:${roomId}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createProvider());
  const attaching = new Map<string, Promise<AttachResult>>();

  server.handle(listRoomsRpc, async (_, { paseo }) => {
    const [rooms, imported] = await Promise.all([
      listRooms(),
      importedRooms(paseo),
    ]);
    return {
      rooms: rooms.map((room) => {
        const availability = roomAvailability(room);
        return {
          ...room,
          available: availability.available,
          reason: availability.reason ?? null,
          importedAgentId: imported.get(room.id)?.id ?? null,
          importedArchived: imported.get(room.id)?.archived ?? false,
          importing: attaching.has(room.id),
        };
      }),
    };
  });

  async function attach(room: Room, paseo: PaseoApi): Promise<AttachResult> {
    try {
      const existing = (await importedRooms(paseo)).get(room.id);
      if (existing) {
        return {
          roomId: room.id,
          status: "already_imported",
          agentId: existing.id,
          error: null,
        };
      }
      const availability = roomAvailability(room);
      if (!availability.available)
        throw new Error(availability.reason ?? "Room cannot be attached");
      // The SDK's create action creates only the Paseo record. This provider's
      // session.open attaches the selected existing Runroom room and persists it.
      const agent = await paseo.agents.create({
        agentId: agentIdForRoom(room.id),
        idempotencyKey: `runroom:${room.id}`,
        config: { provider: "runroom/existing", options: { roomId: room.id } },
        cwd: room.current_directory,
        title: `${room.profile} · ${room.id}`,
        labels: { [roomLabel]: room.id },
      });
      const snapshot = agent.current();
      const persistence = roomPersistenceSchema.safeParse(
        snapshot?.persistence?.metadata?.pluginProviderPersistence,
      );
      if (
        !snapshot ||
        snapshot.status === "initializing" ||
        snapshot.status === "error" ||
        !persistence.success ||
        persistence.data.data.roomId !== room.id
      ) {
        throw new Error(
          snapshot?.lastError ??
            "Paseo did not confirm a ready, persistent Runroom attachment",
        );
      }
      await synchronizeRoom(room.id);
      return {
        roomId: room.id,
        status: "attached",
        agentId: agent.id,
        error: null,
      };
    } catch (error) {
      return {
        roomId: room.id,
        status: "error",
        agentId: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  server.handle(attachRoomsRpc, async ({ roomIds }, { paseo }) => {
    let rooms: Map<string, Room>;
    try {
      rooms = new Map((await listRooms()).map((room) => [room.id, room]));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        results: [...new Set(roomIds)].map((roomId) => ({
          roomId,
          status: "error" as const,
          agentId: null,
          error: message,
        })),
      };
    }
    const results: AttachResult[] = [];
    for (const roomId of new Set(roomIds)) {
      const room = rooms.get(roomId);
      if (!room) {
        results.push({
          roomId,
          status: "error",
          agentId: null,
          error: "Room is no longer listed by Runroom. Refresh the room list.",
        });
        continue;
      }
      let pending = attaching.get(roomId);
      if (!pending) {
        pending = attach(room, paseo);
        attaching.set(roomId, pending);
      }
      try {
        results.push(await pending);
      } finally {
        if (attaching.get(roomId) === pending) attaching.delete(roomId);
      }
    }
    return { results };
  });

  return () => {};
}
