import { execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_CHARS = 16 * 1024;

export const RoomSchema = z.object({
  id: z.string().min(1),
  instance_id: z.string().nullable(),
  profile: z.string(),
  adapter: z.string(),
  current_directory: z.string().startsWith("/"),
  sandbox_directory: z.string().nullable(),
  process_id: z.number().int().positive(),
  attached: z.boolean(),
  exit_code: z.number().int().nullable(),
});

export type Room = z.infer<typeof RoomSchema>;

export interface RoomConnection {
  send(message: unknown): void;
  onMessage(listener: (message: Record<string, unknown>) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): void;
}

export async function listRooms(): Promise<Room[]> {
  const socket = process.env.RUNROOM_SOCKET;
  const { stdout } = await exec(
    process.env.RUNROOM_BIN || "runroom",
    ["rpc-list", "--json", ...(socket ? ["--socket", socket] : [])],
    {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    },
  );
  return z.array(RoomSchema).parse(JSON.parse(stdout));
}

/** Closing this child disconnects the controller, never the daemon-owned harness. */
export async function attachRoom(id: string): Promise<RoomConnection> {
  if (!id || id.startsWith("-") || /[\x00-\x1f\x7f]/.test(id)) {
    throw new Error("Invalid Runroom RPC session ID");
  }
  const socket = process.env.RUNROOM_SOCKET;
  const child = spawn(
    process.env.RUNROOM_BIN || "runroom",
    ["rpc-attach", ...(socket ? ["--socket", socket] : []), "--", id],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const messages = new Set<(message: Record<string, unknown>) => void>();
  const closures = new Set<(error?: Error) => void>();
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let diagnostics = "";
  let ended = false;
  let intentional = false;
  let failure: Error | undefined;
  child.stdout.pause();

  function finish(error?: Error): void {
    if (ended) return;
    ended = true;
    failure = error;
    for (const listener of closures) listener(error);
    messages.clear();
    closures.clear();
  }

  function abort(error: Error): void {
    finish(error);
    child.kill("SIGTERM");
  }

  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(
      -MAX_DIAGNOSTIC_CHARS,
    );
  });
  child.on("error", (error) => finish(error));
  child.stdin.on("error", (error) => {
    if (!intentional) abort(error);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    pending += decoder.write(chunk);
    let newline: number;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, "");
      pending = pending.slice(newline + 1);
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
        abort(new Error("Harness RPC message exceeds 16 MiB"));
        return;
      }
      let message: Record<string, unknown>;
      try {
        message = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
      } catch (error) {
        abort(
          new Error(
            `Invalid harness RPC JSON: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      for (const listener of messages) listener(message);
      if (ended) return;
    }
    if (Buffer.byteLength(pending) > MAX_MESSAGE_BYTES) {
      abort(new Error("Harness RPC message exceeds 16 MiB"));
    }
  });
  child.on("close", (code, signal) => {
    if (intentional) finish();
    else
      finish(
        new Error(
          [
            `Runroom attachment ended (${signal || `exit ${code}`})`,
            pending.trim() ? "Truncated harness RPC message" : "",
            diagnostics.trim(),
          ]
            .filter(Boolean)
            .join(": "),
        ),
      );
  });

  return {
    send(message) {
      if (ended || intentional)
        throw failure || new Error("Runroom attachment is closed");
      const line = JSON.stringify(message) + "\n";
      if (
        Buffer.byteLength(line) + child.stdin.writableLength >
        MAX_MESSAGE_BYTES
      ) {
        throw new Error("Runroom RPC input buffer exceeds 16 MiB");
      }
      child.stdin.write(line);
    },
    onMessage(listener) {
      messages.add(listener);
      child.stdout.resume();
      return () => {
        messages.delete(listener);
        if (!messages.size) child.stdout.pause();
      };
    },
    onClose(listener) {
      if (ended) queueMicrotask(() => listener(failure));
      else closures.add(listener);
      return () => {
        closures.delete(listener);
      };
    },
    close() {
      if (intentional) return;
      intentional = true;
      finish();
      child.kill("SIGTERM");
    },
  };
}
