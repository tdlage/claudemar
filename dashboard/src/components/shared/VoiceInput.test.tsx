import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VoiceInput } from "./VoiceInput";
import { api } from "../../lib/api";

vi.mock("../../lib/api", () => ({ api: { upload: vi.fn() } }));
const addToast = vi.fn();
vi.mock("./Toast", () => ({ useToast: () => ({ addToast }) }));

const stopTrack = vi.fn();
const getUserMedia = vi.fn();
let supported: string[];

class FakeRecorder {
  static isTypeSupported(type: string) { return supported.includes(type); }
  state = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_stream: unknown, options: { mimeType: string }) { this.mimeType = options.mimeType; }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"]) });
    this.onstop?.();
  }
}

function setup() {
  const onTranscription = vi.fn();
  const view = render(<VoiceInput onTranscription={onTranscription} onBusyChange={vi.fn()} disabled={false} iconSize={14} />);
  return { onTranscription, ...view };
}

async function record() {
  fireEvent.click(screen.getByRole("button", { name: "Gravar áudio" }));
  await screen.findByRole("button", { name: "Parar e transcrever" });
}

beforeEach(() => {
  vi.clearAllMocks();
  supported = ["audio/webm;codecs=opus", "audio/webm"];
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  [["audio/mp4"], "audio/mp4"],
  [["audio/webm;codecs=opus"], "audio/webm"],
])("grava no formato aceito pelo aparelho %j, transcreve e solta o microfone", async (types, contentType) => {
  supported = types;
  vi.mocked(api.upload).mockResolvedValue({ text: " Publique o site. " });
  const { onTranscription } = setup();
  await record();
  fireEvent.click(screen.getByRole("button", { name: "Parar e transcrever" }));
  await waitFor(() => expect(onTranscription).toHaveBeenCalledWith("Publique o site."));
  expect(api.upload).toHaveBeenCalledWith("/transcribe", expect.any(Blob), contentType);
  expect(stopTrack).toHaveBeenCalled();
});

it("descartar ou sair da tela não envia o áudio", async () => {
  const { unmount } = setup();
  await record();
  fireEvent.click(screen.getByRole("button", { name: "Descartar gravação" }));
  await screen.findByRole("button", { name: "Gravar áudio" });
  await record();
  act(() => unmount());
  expect(stopTrack).toHaveBeenCalledTimes(2);
  expect(api.upload).not.toHaveBeenCalled();
});

it("explica microfone bloqueado e falha de transcrição", async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException("x", "NotAllowedError"));
  const { onTranscription } = setup();
  fireEvent.click(screen.getByRole("button", { name: "Gravar áudio" }));
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", expect.stringContaining("microfone está bloqueado")));
  vi.mocked(api.upload).mockRejectedValueOnce(new Error("Tente de novo."));
  await record();
  fireEvent.click(screen.getByRole("button", { name: "Parar e transcrever" }));
  await waitFor(() => expect(addToast).toHaveBeenCalledWith("error", "Tente de novo."));
  expect(onTranscription).not.toHaveBeenCalled();
});
