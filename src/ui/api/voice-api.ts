import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";
import { stampedFetch } from "@/lib/stamped-fetch";
import { ModelGoneError, modelGoneFrom } from "@/lib/model-gone";

export const SAMPLE_PHRASE = "Hello. This is how I'll sound.";

/**
 * `voices` are candidates in preference order (see voice-candidates.ts); the
 * server speaks in the first one the active TTS provider offers, else its
 * default. Omit or pass [] for the provider default. Aborting `signal`
 * rejects with axios's cancel error, passed through as-is.
 */
export async function postSpeak(text: string, voices?: readonly string[], signal?: AbortSignal): Promise<Blob> {
  try {
    const body: { text: string; voices?: readonly string[] } = { text };
    if (voices && voices.length > 0) body.voices = voices;
    // 300s timeout override — TTS synthesis of long text (up to SPEAK_TEXT_MAX =
    // 25000 chars) can exceed authApi's 30s default (main-axios.ts) and surface
    // as an ECONNABORTED that dbHealthMonitor.isBackendUnreachable mis-categorises
    // as "backend unreachable", firing database-connection-degraded → AppShell toast.
    const response = await authApi.post("/voice/speak", body, {
      responseType: "blob",
      timeout: 300_000,
      signal,
    });
    return response.data as Blob;
  } catch (error) {
    if (axios.isCancel(error)) throw error;
    // A retired model: keep the server's plain message (blob body → JSON).
    const data = (error as { response?: { data?: unknown } })?.response?.data;
    if (data instanceof Blob) {
      const gone = modelGoneFrom(await data.text().then((t) => JSON.parse(t) as unknown).catch(() => null));
      if (gone) throw new ModelGoneError(gone);
    }
    handleApiError(error, "speak message");
  }
}

/**
 * The error for a failed speak-stream response: a ModelGoneError carrying the
 * server's plain message when the provider no longer offers the model, else
 * "postSpeakStream returned <status>" (speakErrorStatus reads it back).
 */
export async function speakResponseError(res: Response): Promise<Error> {
  const body = await res.json().catch(() => null);
  const gone = modelGoneFrom(body);
  return gone ? new ModelGoneError(gone) : new Error(`postSpeakStream returned ${res.status}`);
}

/**
 * Streaming variant of postSpeak (patch #237 / Phase 19).
 *
 * Returns the raw Response with an unread body — caller drives
 * response.body.getReader() for Web Audio API progressive decode.
 *
 * JWT is attached manually because fetch() is not routed through
 * main-axios.ts's request interceptor.
 *
 * Does NOT throw on non-2xx — caller inspects response.ok / response.status
 * and surfaces errors via toast.
 */
export async function postSpeakStream(
  text: string,
  voices?: readonly string[],
  signal?: AbortSignal,
): Promise<Response> {
  const body: { text: string; voices?: readonly string[] } = { text };
  if (voices && voices.length > 0) body.voices = voices;

  const jwt = localStorage.getItem("jwt");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (jwt) headers["Authorization"] = `Bearer ${jwt}`;

  // Phase 111 SKEW-04: stamped-fetch lane. stampedFetch preserves the
  // Authorization header we set above AND adds X-Skynet-Client-Build.
  // Streaming semantics preserved — response.body remains a ReadableStream.
  return stampedFetch("/voice/speak-stream", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
}


/** One voice the active TTS provider offers. */
export interface VoiceOption {
  /** Saved in identity/role frontmatter and sent back when speaking. */
  id: string;
  name: string;
  description?: string;
}

export interface VoiceCatalog {
  voices: VoiceOption[];
  /** Voice used when nothing saved is available on the active provider. */
  defaultVoice: string;
  /**
   * Names for every voice id the server can label (all providers' fixed lists
   * + the active list) — lets a voice saved under another provider show by name.
   */
  labels?: Record<string, string>;
  /** True when the provider's list couldn't be fetched (voices is then empty). */
  listError: boolean;
}

/** GET /voice/voices — the active TTS provider's voice list. Throws on non-2xx. */
export async function fetchVoiceCatalog(): Promise<VoiceCatalog> {
  try {
    const response = await authApi.get("/voice/voices");
    return response.data as VoiceCatalog;
  } catch (error) {
    handleApiError(error, "load voices");
  }
}

/** One configured TTS or STT provider as GET /voice/providers reports it. */
export interface TtsProviderStatus {
  /** Provider id, or null when unset (backup) or not usable (see error). */
  id: string | null;
  label: string | null;
  /** Why the configured value isn't in use. */
  error?: string;
}

/** Main and backup providers for one direction (read-aloud or voice input). */
export interface VoiceProviderPair {
  primary: TtsProviderStatus;
  backup: TtsProviderStatus;
}

/**
 * GET /voice/providers (admin) — the configured main and backup TTS
 * providers, plus the STT pair under `stt`.
 */
export async function getTtsProviders(): Promise<VoiceProviderPair & { stt: VoiceProviderPair }> {
  try {
    const response = await authApi.get("/voice/providers");
    return response.data;
  } catch (error) {
    handleApiError(error, "load voice providers");
  }
}
