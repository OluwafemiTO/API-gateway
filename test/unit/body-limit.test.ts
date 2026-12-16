import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  BodyTooLargeError,
  declaredLength,
  limitBody,
} from "../../src/proxy/body-limit.js";

async function collect(body: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(chunk);
  return Buffer.concat(parts);
}

const source = (...sizes: number[]) =>
  Readable.from(sizes.map((size) => Buffer.alloc(size, 0x61)));

describe("limitBody", () => {
  it("passes a body under the limit through unchanged", async () => {
    const limited = limitBody(source(3, 4), 10);
    assert.equal((await collect(limited.body)).length, 7);
    assert.equal(limited.exceeded(), false);
  });

  it("allows a body exactly at the limit", async () => {
    const limited = limitBody(source(5, 5), 10);
    assert.equal((await collect(limited.body)).length, 10);
    assert.equal(limited.exceeded(), false);
  });

  it("throws BodyTooLargeError one byte over the limit", async () => {
    const limited = limitBody(source(5, 6), 10);
    await assert.rejects(collect(limited.body), BodyTooLargeError);
    assert.equal(limited.exceeded(), true);
  });

  it("does not destroy the source stream when the limit is crossed", async () => {
    // A real upload is still open when the limit is hit. A PassThrough that
    // is written to but never ended models that. (A source that has already
    // ended would destroy itself and make this test meaningless.)
    const incoming = new PassThrough();
    incoming.write(Buffer.alloc(8, 0x61));
    incoming.write(Buffer.alloc(8, 0x61));

    const limited = limitBody(incoming, 10);
    await assert.rejects(collect(limited.body), BodyTooLargeError);

    assert.equal(limited.exceeded(), true);
    assert.equal(incoming.destroyed, false);
    incoming.destroy();
  });
});

describe("declaredLength", () => {
  it("parses a valid Content-Length", () => {
    assert.equal(declaredLength({ "content-length": "123" }), 123);
    assert.equal(declaredLength({ "content-length": "0" }), 0);
  });

  it("returns null when absent or unusable", () => {
    assert.equal(declaredLength({}), null);
    assert.equal(declaredLength({ "content-length": "abc" }), null);
    assert.equal(declaredLength({ "content-length": "-1" }), null);
  });
});
