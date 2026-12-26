import { expect, it } from "vitest";

import { decodeFrames, encodeFrame, OPCODE } from "./websocket.ts";

it.each([0, 125, 126, 65535, 65536])("round-trips a frame of %i bytes, masked or not", (length) => {
  const payload = Buffer.alloc(length, 0x61);
  for (const masked of [false, true]) {
    const frame = encodeFrame(masked, OPCODE.text, payload);
    const { frames, rest } = decodeFrames(Buffer.concat([frame, frame.subarray(0, 1)]));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ fin: true, opcode: OPCODE.text });
    expect(frames[0]!.payload.equals(payload)).toBe(true);
    expect(rest).toHaveLength(1);
  }
});
