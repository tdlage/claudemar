import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import express from "express";

Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "test-token", ALLOWED_CHAT_ID: "1", OPENAI_API_KEY: "" });
const { transcriptionRouter } = await import("../src/server/routes/transcription.js");

const server = express().use("/api/transcribe", transcriptionRouter).listen(0, "127.0.0.1");
await new Promise((done) => server.once("listening", done));
after(() => server.close());

async function send(contentType: string, body: string) {
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/transcribe`, { method: "POST", headers: { "content-type": contentType }, body });
  return { status: response.status, error: ((await response.json()) as { error: string }).error };
}

test("recusa corpo que não é áudio e avisa quando falta configurar a transcrição", async () => {
  assert.deepEqual(await send("text/plain", "oi"), { status: 400, error: "Nenhum áudio recebido." });
  const missing = await send("audio/mp4", "audio");
  assert.equal(missing.status, 503);
  assert.match(missing.error, /OPENAI_API_KEY/);
});
