import { createHash } from "node:crypto";

/** Request header that offers compression. Remove it, because `MessageReader` cannot read compressed messages. */
export const EXTENSIONS_HEADER = "sec-websocket-extensions";

const CONTINUATION = 0;
const TEXT = 1;
const FIRST_CONTROL = 8;

/** Reads the text messages out of the bytes of one direction of a WebSocket connection. */
export class MessageReader {
  #pending = Buffer.alloc(0);
  #parts: Buffer[] = [];

  /** `rest` is the number of bytes pushed so far that follow the message. */
  constructor(readonly onMessage: (text: string, rest: number) => void) {}

  push(chunk: Buffer): void {
    this.#pending = Buffer.concat([this.#pending, chunk]);
    while (this.#readFrame());
  }

  /** Returns whether a whole frame was there. */
  #readFrame(): boolean {
    const bytes = this.#pending;
    if (bytes.length < 2) return false;
    const [first = 0, second = 0] = bytes;
    if (first & 0x70) throw new Error("The bench cannot read compressed WebSocket messages");
    let length = second & 0x7f;
    let offset = 2;
    if (length >= 126) {
      const size = length === 126 ? 2 : 8;
      if (bytes.length < offset + size) return false;
      length = size === 2 ? bytes.readUInt16BE(offset) : Number(bytes.readBigUInt64BE(offset));
      offset += size;
    }
    const mask = second & 0x80 ? bytes.subarray(offset, offset + 4) : undefined;
    if (mask) offset += 4;
    if (bytes.length < offset + length) return false;
    this.#pending = bytes.subarray(offset + length);

    const opcode = first & 0x0f;
    if (opcode >= FIRST_CONTROL) return true;
    if (opcode !== TEXT && opcode !== CONTINUATION) throw new Error("The bench only expects text messages");
    const payload = Buffer.from(bytes.subarray(offset, offset + length));
    if (mask)
      for (const [index, byte] of payload.entries()) payload[index] = byte ^ mask.readUInt8(index % 4);
    this.#parts.push(payload);
    if (first & 0x80)
      this.onMessage(Buffer.concat(this.#parts.splice(0)).toString("utf8"), this.#pending.length);
    return true;
  }
}

/** One text message as a server sends it. */
export function serverMessage(text: string): Buffer {
  const payload = Buffer.from(text);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const head = Buffer.alloc(10);
  head.writeUInt8(0x81, 0);
  head.writeUInt8(127, 1);
  head.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([head, payload]);
}

/** Answer that accepts a handshake with this `sec-websocket-key`. */
export function acceptance(key: string): string {
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  return rawHead(101, { upgrade: "websocket", connection: "Upgrade", "sec-websocket-accept": accept });
}

/** Status line and headers of a response that is written to a socket directly. */
export function rawHead(status: number, headers: Record<string, string | number>): string {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  return [`HTTP/1.1 ${status} Bench`, ...lines, "", ""].join("\r\n");
}
