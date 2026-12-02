// Zero-dependency RFC 6455 WebSocket upgrade & framing helper for binary JPEG
// browser screencast streaming and JSON control/status/cursor telemetry.

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_INCOMING_FRAME_BYTES = 64 * 1024;
const MAX_BACKPRESSURE_BYTES = 512 * 1024;

export type WsConnection = {
  readonly sendBinary: (payload: Buffer) => boolean;
  readonly sendText: (text: string) => boolean;
  readonly sendJson: (payload: unknown) => boolean;
  readonly sendPing: () => void;
  readonly close: (code?: number) => void;
  readonly isClosed: () => boolean;
  onText: ((text: string) => void) | null;
  onClose: (() => void) | null;
};

/** Encodes a single unmasked server-to-client RFC 6455 frame. */
export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  try {
    socket.end(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
}

/**
 * Completes an RFC 6455 WebSocket handshake on a raw HTTP upgrade socket.
 * Returns null if the request is not a valid WebSocket upgrade.
 */
export function acceptWebSocketUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer = Buffer.alloc(0),
): WsConnection | null {
  const upgrade = req.headers.upgrade;
  const key = req.headers["sec-websocket-key"];
  if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") return null;
  if (typeof key !== "string" || key.trim() === "") return null;

  const accept = createHash("sha1")
    .update(`${key.trim()}${WS_MAGIC_GUID}`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );

  let closed = false;
  let recvBuffer: Buffer = Buffer.alloc(0);

  const conn: WsConnection = {
    sendBinary(payload: Buffer): boolean {
      if (closed || socket.destroyed) return false;
      // Drop video frames under TCP backpressure so interactive latency stays low.
      if (socket.writableLength > MAX_BACKPRESSURE_BYTES) return false;
      try {
        socket.write(encodeWsFrame(0x2, payload));
        return true;
      } catch {
        markClosed();
        return false;
      }
    },
    sendText(text: string): boolean {
      if (closed || socket.destroyed) return false;
      try {
        socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
        return true;
      } catch {
        markClosed();
        return false;
      }
    },
    sendJson(payload: unknown): boolean {
      return conn.sendText(JSON.stringify(payload));
    },
    sendPing(): void {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
      } catch {
        markClosed();
      }
    },
    close(code = 1000): void {
      if (closed) return;
      const body = Buffer.allocUnsafe(2);
      body.writeUInt16BE(code, 0);
      try {
        if (!socket.destroyed) socket.write(encodeWsFrame(0x8, body));
      } catch {
        // Ignore write error while closing.
      }
      markClosed();
      try {
        socket.end();
        socket.destroy();
      } catch {
        // Ignore destroy errors.
      }
    },
    isClosed: () => closed,
    onText: null,
    onClose: null,
  };

  function markClosed(): void {
    if (closed) return;
    closed = true;
    conn.onClose?.();
    if (!socket.destroyed) {
      socket.destroy();
    }
  }

  function processBuffer(): void {
    while (recvBuffer.length >= 2) {
      const byte0 = recvBuffer[0]!;
      const byte1 = recvBuffer[1]!;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuffer.length < 4) return;
        payloadLen = recvBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuffer.length < 10) return;
        const bigLen = recvBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_INCOMING_FRAME_BYTES)) {
          conn.close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_INCOMING_FRAME_BYTES) {
        conn.close(1009);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalLength = offset + maskBytes + payloadLen;
      if (recvBuffer.length < totalLength) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = recvBuffer.subarray(offset, offset + 4);
        const data = recvBuffer.subarray(offset + 4, totalLength);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = data[i]! ^ mask[i & 3]!;
        }
      } else {
        recvBuffer.copy(payload, 0, offset, totalLength);
      }

      recvBuffer = recvBuffer.subarray(totalLength);

      if (opcode === 0x8) {
        conn.close(1000);
        return;
      }
      if (opcode === 0x9) {
        // Respond to ping with pong.
        if (!closed && !socket.destroyed) {
          try {
            socket.write(encodeWsFrame(0xa, payload));
          } catch {
            markClosed();
            return;
          }
        }
        continue;
      }
      if (opcode === 0x1) {
        try {
          conn.onText?.(payload.toString("utf8"));
        } catch {
          // Handler errors never tear down the transport.
        }
      }
    }
  }

  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    recvBuffer = recvBuffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([recvBuffer, chunk]);
    if (recvBuffer.length > MAX_INCOMING_FRAME_BYTES * 2) {
      conn.close(1009);
      return;
    }
    processBuffer();
  });
  socket.on("close", markClosed);
  socket.on("end", markClosed);
  socket.on("error", markClosed);

  if (head.length > 0) {
    recvBuffer = Buffer.from(head);
    processBuffer();
  }

  return conn;
}
