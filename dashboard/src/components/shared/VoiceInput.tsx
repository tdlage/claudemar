import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";
import { api } from "../../lib/api";
import { useToast } from "./Toast";

const MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"];
const AUDIO_BITS_PER_SECOND = 32_000;
const MAX_RECORDING_SECONDS = 600;

type Phase = "idle" | "starting" | "recording" | "transcribing";

interface VoiceInputProps {
  onTranscription: (text: string) => void;
  onBusyChange: (busy: boolean) => void;
  disabled: boolean;
  iconSize: number;
}

function microphoneError(err: unknown): string {
  if (err instanceof DOMException && err.name === "NotAllowedError") return "O microfone está bloqueado. Libere o acesso nas permissões do navegador.";
  if (err instanceof DOMException && err.name === "NotFoundError") return "Nenhum microfone encontrado neste aparelho.";
  return "Não foi possível iniciar a gravação neste navegador.";
}

export function VoiceInput({ onTranscription, onBusyChange, disabled, iconSize }: VoiceInputProps) {
  const { addToast } = useToast();
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const discardRef = useRef(false);
  const mountedRef = useRef(true);
  const deliverRef = useRef(onTranscription);

  useEffect(() => { deliverRef.current = onTranscription; }, [onTranscription]);
  useEffect(() => { onBusyChange(phase !== "idle"); }, [phase, onBusyChange]);

  const finish = useCallback((discard: boolean) => {
    if (recorderRef.current?.state !== "recording") return;
    discardRef.current = discard;
    recorderRef.current.stop();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      finish(true);
    };
  }, [finish]);

  useEffect(() => {
    if (phase !== "recording") return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setSeconds(elapsed);
      if (elapsed >= MAX_RECORDING_SECONDS) finish(false);
    }, 500);
    return () => clearInterval(timer);
  }, [phase, finish]);

  const transcribe = async (audio: Blob, contentType: string) => {
    setPhase("transcribing");
    try {
      const { text } = await api.upload<{ text: string }>("/transcribe", audio, contentType);
      if (!mountedRef.current) return;
      if (text.trim()) deliverRef.current(text.trim());
      else addToast("warning", "Não deu para entender o áudio. Grave de novo.");
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : "Não foi possível transcrever o áudio.");
    } finally {
      setPhase("idle");
    }
  };

  const start = async () => {
    setPhase("starting");
    let stream: MediaStream | null = null;
    const release = () => stream?.getTracks().forEach((track) => track.stop());
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mountedRef.current) { release(); return; }
      const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
      recorder.onstop = () => {
        release();
        const contentType = recorder.mimeType.split(";")[0];
        const audio = new Blob(chunks, { type: contentType });
        if (discardRef.current || audio.size === 0) setPhase("idle");
        else void transcribe(audio, contentType);
      };
      recorderRef.current = recorder;
      discardRef.current = false;
      recorder.start();
      setSeconds(0);
      setPhase("recording");
    } catch (err) {
      release();
      setPhase("idle");
      addToast("error", microphoneError(err));
    }
  };

  const buttonClass = "inline-flex items-center justify-center shrink-0 h-11 min-w-11 md:h-auto md:min-w-0 p-1.5 rounded-xl md:rounded-md transition-colors disabled:opacity-50";

  if (phase === "recording") {
    return (
      <>
        <button type="button" onClick={() => finish(true)} aria-label="Descartar gravação" title="Descartar gravação" className={`${buttonClass} text-text-muted hover:text-danger`}>
          <X size={iconSize} />
        </button>
        <button type="button" onClick={() => finish(false)} aria-label="Parar e transcrever" title="Parar e transcrever" className={`${buttonClass} gap-1.5 px-2.5 bg-danger/15 text-danger hover:bg-danger/25`}>
          <Square size={14} />
          <span className="text-xs tabular-nums">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>
        </button>
      </>
    );
  }
  const busy = phase !== "idle";
  const label = phase === "transcribing" ? "Transcrevendo…" : "Gravar áudio";
  return (
    <button type="button" onClick={() => void start()} disabled={disabled || busy} aria-label={label} title={label} className={`${buttonClass} text-text-muted hover:text-text-secondary hover:bg-surface-hover`}>
      {busy ? <Loader2 size={iconSize} className="animate-spin" /> : <Mic size={iconSize} />}
    </button>
  );
}
