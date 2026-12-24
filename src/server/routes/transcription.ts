import { Router, raw } from "express";
import { config } from "../../config.js";
import { transcribeAudio } from "../../transcription.js";

const AUDIO_LIMIT = "10mb";

function extensionOf(contentType: string): string {
  if (contentType.includes("wav")) return "wav";
  return contentType.includes("mp4") ? "m4a" : "webm";
}

export const transcriptionRouter = Router();

transcriptionRouter.post("/", raw({ type: "audio/*", limit: AUDIO_LIMIT }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "Nenhum áudio recebido." });
    return;
  }
  if (!config.openaiApiKey) {
    res.status(503).json({ error: "A transcrição de voz não está configurada. O administrador precisa definir OPENAI_API_KEY." });
    return;
  }
  try {
    res.json({ text: await transcribeAudio(req.body, `recording.${extensionOf(req.headers["content-type"] ?? "")}`) });
  } catch (err) {
    console.error("[transcription] falhou:", err instanceof Error ? err.message : String(err));
    res.status(502).json({ error: "Não foi possível transcrever o áudio. Tente de novo." });
  }
});
