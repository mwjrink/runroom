import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const roomPersistenceSchema = z.object({
  version: z.literal(1),
  data: z.object({ roomId: z.string().min(1) }),
});
export const roomSchema = z.object({
  id: z.string(),
  instance_id: z.string().nullable(),
  profile: z.string(),
  adapter: z.string(),
  current_directory: z.string(),
  sandbox_directory: z.string().nullable(),
  process_id: z.number().nullable(),
  attached: z.boolean(),
  exit_code: z.number().nullable(),
  available: z.boolean(),
  reason: z.string().nullable(),
  importedAgentId: z.string().nullable(),
  importing: z.boolean(),
  importedArchived: z.boolean(),
});
export type ListedRoom = z.infer<typeof roomSchema>;

export const attachResultSchema = z.object({
  roomId: z.string(),
  status: z.enum(["attached", "already_imported", "error"]),
  agentId: z.string().nullable(),
  error: z.string().nullable(),
});
export type AttachResult = z.infer<typeof attachResultSchema>;

export const listRoomsRpc = defineRpc({
  name: "rooms.list",
  input: z.object({}),
  output: z.object({ rooms: z.array(roomSchema) }),
});

export const attachRoomsRpc = defineRpc({
  name: "rooms.attach",
  input: z.object({ roomIds: z.array(z.string().min(1)).min(1) }),
  output: z.object({ results: z.array(attachResultSchema) }),
});
