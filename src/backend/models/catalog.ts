/**
 * models/catalog.ts — every outside AI model the app names, one slot per
 * place it's used. Each slot's default lives here and only here; the code
 * that calls the provider asks choices.ts for the model in effect.
 *
 * Admin → Models lists these slots. Adding a model anywhere in the app means
 * adding a slot here (catalog.test.ts fails on a model name found in the
 * backend that no slot carries).
 */

export type ModelProvider = "openai" | "elevenlabs" | "gemini" | "mistral" | "groq" | "polly" | "bedrock" | "twilio";

export type ModelGroup = "pictures" | "read-aloud" | "speech-to-text" | "phone";

export interface ModelSlot {
  id: string;
  group: ModelGroup;
  /** What the model is for, as the admin reads it. */
  label: string;
  provider: ModelProvider;
  default: string;
  /**
   * Choices when the provider has no list to ask (Amazon's voice engines,
   * Twilio's speech recognition). Absent = the provider's live list.
   */
  fixedOptions?: readonly string[];
  /** Why there's no Try, when there isn't one. */
  noTry?: string;
  /** Start of the "model is gone" message: "<what> right now: …". */
  goneWhat: string;
}

export const PROVIDER_LABELS: Record<ModelProvider, string> = {
  openai: "OpenAI",
  elevenlabs: "ElevenLabs",
  gemini: "Google Gemini",
  mistral: "Mistral",
  groq: "Groq",
  polly: "Amazon Polly",
  bedrock: "Amazon Bedrock",
  twilio: "Twilio",
};

export const GROUP_LABELS: Record<ModelGroup, string> = {
  pictures: "Pictures",
  "read-aloud": "Reading replies aloud",
  "speech-to-text": "Speech to text",
  phone: "Phone calls",
};

export const MODEL_SLOTS: readonly ModelSlot[] = [
  {
    id: "avatar-image",
    group: "pictures",
    label: "Role and agent pictures",
    provider: "openai",
    default: "gpt-image-2.6-flare",
    goneWhat: "Pictures for roles and agents can't be made",
  },
  {
    id: "avatar-drafter",
    group: "pictures",
    label: "Picture descriptions (written before each role or agent picture is drawn)",
    provider: "openai",
    default: "gpt-5.4-mini",
    goneWhat: "Pictures for roles and agents can't be made",
  },
  {
    id: "image-service",
    group: "pictures",
    label: "Pictures agents make",
    provider: "openai",
    default: "gpt-image-2.6-flare",
    goneWhat: "Agents can't make pictures",
  },
  {
    id: "tts-elevenlabs",
    group: "read-aloud",
    label: "Reading aloud with ElevenLabs",
    provider: "elevenlabs",
    default: "eleven_multilingual_v2",
    goneWhat: "Replies can't be read aloud with ElevenLabs",
  },
  {
    id: "tts-gemini",
    group: "read-aloud",
    label: "Reading aloud with Google Gemini",
    provider: "gemini",
    default: "gemini-3.8-flash-tts",
    goneWhat: "Replies can't be read aloud with Google Gemini",
  },
  {
    id: "tts-polly",
    group: "read-aloud",
    label: "Reading aloud with Amazon Polly (voice engine)",
    provider: "polly",
    default: "generative",
    // Engines every voice offered here supports (long-form covers only a few voices).
    fixedOptions: ["generative", "neural", "standard"],
    goneWhat: "Replies can't be read aloud with Amazon Polly",
  },
  {
    id: "stt-elevenlabs",
    group: "speech-to-text",
    label: "Speech to text with ElevenLabs",
    provider: "elevenlabs",
    default: "scribe_v2",
    goneWhat: "Speech can't be turned into text with ElevenLabs",
  },
  {
    id: "stt-mistral",
    group: "speech-to-text",
    label: "Speech to text with Mistral",
    provider: "mistral",
    default: "voxtral-mini-transcribe-3",
    goneWhat: "Speech can't be turned into text with Mistral",
  },
  {
    id: "stt-groq",
    group: "speech-to-text",
    label: "Speech to text with Groq",
    provider: "groq",
    default: "whisper-large-v3-turbo",
    goneWhat: "Speech can't be turned into text with Groq",
  },
  {
    id: "stt-openai",
    group: "speech-to-text",
    label: "Speech to text with OpenAI",
    provider: "openai",
    default: "gpt-transcribe",
    goneWhat: "Speech can't be turned into text with OpenAI",
  },
  {
    id: "stt-bedrock",
    group: "speech-to-text",
    label: "Speech to text with Amazon Nova Sonic",
    provider: "bedrock",
    default: "amazon.nova-2-sonic-v1:0",
    fixedOptions: ["amazon.nova-2-sonic-v1:0", "amazon.nova-sonic-v1:0"],
    goneWhat: "Speech can't be turned into text with Amazon",
  },
  {
    id: "phone-speech",
    group: "phone",
    label: "Understanding the reply when someone answers a call",
    provider: "twilio",
    default: "googlev2_telephony",
    fixedOptions: [
      "googlev2_telephony",
      "googlev2_telephony_short",
      "googlev2_long",
      "googlev2_short",
      "deepgram_nova-3",
      "deepgram_nova-2",
      "phone_call",
      "numbers_and_commands",
      "default",
    ],
    noTry: "Can only be tried on a real call.",
    goneWhat: "Replies on phone calls can't be understood",
  },
];

export function findSlot(id: string): ModelSlot | undefined {
  return MODEL_SLOTS.find((s) => s.id === id);
}

export function slotDefault(id: string): string {
  const slot = findSlot(id);
  if (!slot) throw new Error(`unknown model slot ${id}`);
  return slot.default;
}
