import { expect, it } from "vitest";

import { decodeFrames, encodeFrame, MessageAssembler, OPCODE } from "./websocket.ts";

const LIMIT = 16 * 1024 * 1024;
const text = (fin: boolean, length: number) => ({
  fin,
  opcode: OPCODE.text,
  payload: Buffer.alloc(length, 0x61),
});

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

it("rejects several valid fragments whose total exceeds 16 MiB", () => {
  const assembler = new MessageAssembler(() => undefined);
  assembler.accept([text(false, LIMIT / 2)]);
  assembler.accept([text(false, LIMIT / 2)]);
  expect(() => assembler.accept([text(true, 1)])).toThrow("native message too large");
});

it("accepts the exact limit across fragments and preserves ping/pong handling", () => {
  const replies: { opcode: number; payload: Buffer }[] = [];
  const assembler = new MessageAssembler((opcode, payload) => {
    replies.push({ opcode, payload });
  });
  const ping = Buffer.from("ping");
  expect(assembler.accept([text(false, LIMIT - 1)])).toEqual([]);
  expect(assembler.accept([{ fin: true, opcode: OPCODE.ping, payload: ping }])).toEqual([]);
  expect(
    assembler.accept([{ fin: true, opcode: OPCODE.pong, payload: Buffer.from("pong") }]),
  ).toEqual([]);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.opcode).toBe(OPCODE.pong);
  expect(replies[0]!.payload.equals(ping)).toBe(true);
  const messages = assembler.accept([text(true, 1)]);
  expect(messages).toHaveLength(1);
  expect(messages?.[0]).toHaveLength(LIMIT);
  expect(assembler.accept([text(true, 1)])).toEqual(["a"]);
});
