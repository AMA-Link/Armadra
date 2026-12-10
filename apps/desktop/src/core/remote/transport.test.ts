import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { FrameDecoder, MAX_FRAME } from "./frames";
import {
  CLOSE_UNSUPPORTED_DATA,
  LINK_SLICE_BYTES,
  type SocketLike,
  childLink,
  socketLink,
} from "./transport";
import { Connection } from "./worker";

class FakeSocket extends EventEmitter implements SocketLike {
  binaryType = "blob";
  readyState = 1;
  sent: Uint8Array[] = [];
  closed: { code?: number; reason?: string } | undefined;
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
    this.emit("close");
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    this.on(type, listener as (...args: unknown[]) => void);
  }
  deliver(data: unknown): void {
    this.emit("message", { data });
  }
}

describe("socketLink", () => {
  it("turns binary messages into a byte stream, ignoring message boundaries", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    const chunks: Buffer[] = [];
    link.input.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.deliver(new Uint8Array([1, 2]).buffer);
    socket.deliver(new Uint8Array([3]));
    await new Promise((resolve) => setImmediate(resolve));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    expect(socket.binaryType).toBe("arraybuffer");
  });

  it("slices a large write at 1 MiB", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    await new Promise<void>((resolve, reject) =>
      link.output.write(Buffer.alloc(LINK_SLICE_BYTES * 2 + 5), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    expect(socket.sent.map((part) => part.byteLength)).toEqual([
      LINK_SLICE_BYTES,
      LINK_SLICE_BYTES,
      5,
    ]);
  });

  it("closes with 1003 on a text message and tells listeners once", () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    let closes = 0;
    link.onClose(() => (closes += 1));
    socket.deliver("not bytes");
    socket.emit("close");
    expect(socket.closed?.code).toBe(CLOSE_UNSUPPORTED_DATA);
    expect(closes).toBe(1);
  });

  it("refuses writes once the socket is no longer open", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    socket.readyState = 3;
    await expect(
      new Promise<void>((resolve, reject) =>
        link.output.write(Buffer.from("x"), (error) =>
          error ? reject(error) : resolve(),
        ),
      ),
    ).rejects.toThrow();
  });
});

describe("Connection over a link", () => {
  it("refuses an oversized request before writing anything", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    const connection = new Connection(link, () => {});
    const outcome = await connection.call("p-x", "files.write", {
      blob: "x".repeat(MAX_FRAME + 1),
    });
    expect(outcome).toBe("tooLarge");
    expect(socket.sent).toHaveLength(0);
  });

  it("reports a failed write as `write`, so the caller may resend once", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    const connection = new Connection(link, () => {});
    socket.readyState = 3;
    expect(await connection.call("p-x", "files.list", {})).toBe("write");
  });

  it("routes unsolicited frames to the event sink and answers by request id", async () => {
    const socket = new FakeSocket();
    const link = socketLink(socket);
    const events: unknown[] = [];
    const connection = new Connection(link, (event) => events.push(event));
    connection.instanceId = "i1";
    const decoder = new FrameDecoder();
    const pending = connection.call("p-x", "files.list", {});
    await new Promise((resolve) => setImmediate(resolve));
    const request = decoder.push(
      Buffer.from(socket.sent[0] as Uint8Array),
    )[0] as {
      requestId: string;
    };
    const frame = (value: unknown): Uint8Array => {
      const body = Buffer.from(JSON.stringify(value));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.byteLength);
      return Buffer.concat([head, body]);
    };
    socket.deliver(
      frame({ requestId: "", instanceId: "i1", result: { type: "watch" } }),
    );
    socket.deliver(
      frame({ requestId: request.requestId, instanceId: "i1", result: 7 }),
    );
    expect(await pending).toMatchObject({ result: 7 });
    expect(events).toEqual([{ type: "watch" }]);
  });
});

describe("childLink", () => {
  it("fires close once however the child ends", () => {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdout,
      stdin: new PassThrough(),
      kill: () => true,
    });
    const link = childLink(child as never);
    let closes = 0;
    link.onClose(() => (closes += 1));
    stdout.end();
    child.emit("close");
    child.emit("error", new Error("x"));
    expect(closes).toBe(1);
    let late = 0;
    link.onClose(() => (late += 1));
    expect(late).toBe(1);
  });
});
