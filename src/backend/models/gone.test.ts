import { describe, it, expect } from "vitest";
import { ModelGoneError, isAwsModelGoneError, isModelGoneResponse, modelGoneBody, modelGoneMessage } from "./gone.js";

// Bodies as the providers sent them (captured 2026-12-10).
const OPENAI_CHAT_404 =
  '{ "error": { "message": "The model `zz-retired` does not exist or you do not have access to it.", "type": "invalid_request_error", "param": null, "code": "model_not_found" } }';
const OPENAI_IMAGE_400 =
  "{ \"error\": { \"message\": \"The model 'gpt-image-1.5' does not exist.\", \"type\": \"image_generation_user_error\", \"param\": \"model\", \"code\": \"invalid_value\" } }";
const ELEVENLABS_TTS_400 =
  '{"detail":{"type":"invalid_request","code":"bad_request","message":"An invalid ID has been received for voice: \'zz-retired\'. Make sure to provide a correct one.","status":"invalid_uid"}}';
const ELEVENLABS_STT_400 =
  '{"detail":{"type":"validation_error","code":"unsupported_model","message":"\'zz-retired\' is not a valid model_id. Available models: \'scribe_v1\', \'scribe_v2\'","status":"invalid_model_id"}}';
const MISTRAL_400 = '{"object":"error","message":"Invalid model: zz-retired","type":"invalid_model","param":null,"code":"1500"}';
const GROQ_DECOMMISSIONED_400 =
  '{"error":{"message":"The model `distil-whisper-large-v3-en` has been decommissioned and is no longer supported.","type":"invalid_request_error"}}';
const GEMINI_404 = '{"error":{"message":"Model \'zz-retired\' not found. Did you mean \'gemini-4-neon\'?","code":"not_found"}}';

describe("isModelGoneResponse", () => {
  it.each([
    ["OpenAI chat", "zz-retired", 404, OPENAI_CHAT_404],
    ["OpenAI images", "gpt-image-1.5", 400, OPENAI_IMAGE_400],
    ["ElevenLabs speech (worded as a voice)", "zz-retired", 400, ELEVENLABS_TTS_400],
    ["ElevenLabs transcription", "zz-retired", 400, ELEVENLABS_STT_400],
    ["Mistral", "zz-retired", 400, MISTRAL_400],
    ["Groq decommissioned", "distil-whisper-large-v3-en", 400, GROQ_DECOMMISSIONED_400],
    ["Gemini", "zz-retired", 404, GEMINI_404],
  ])("recognises %s", (_name, model, status, body) => {
    expect(isModelGoneResponse(model, status, body)).toBe(true);
  });

  it("needs the model's own name in the answer, so a bad voice isn't mistaken for it", () => {
    const badVoice = ELEVENLABS_TTS_400.replace("zz-retired", "SAz9YHcvj6GT2YYXdXww");
    expect(isModelGoneResponse("eleven_multilingual_v2", 400, badVoice)).toBe(false);
  });

  it("needs the model named as such, so a short name can't match by accident", () => {
    expect(isModelGoneResponse("v2", 404, '{"error":{"message":"Endpoint /v2/models not found"}}')).toBe(false);
    expect(isModelGoneResponse("x", 400, MISTRAL_400.replace("zz-retired", "x"))).toBe(true);
    expect(isModelGoneResponse("zz", 400, MISTRAL_400)).toBe(false);
    expect(isModelGoneResponse("m1", 404, '{"error":"model \\"m1\\" not found"}')).toBe(true);
  });

  it("ignores other statuses and other complaints", () => {
    expect(isModelGoneResponse("zz-retired", 401, OPENAI_CHAT_404)).toBe(false);
    expect(isModelGoneResponse("zz-retired", 500, OPENAI_CHAT_404)).toBe(false);
    expect(isModelGoneResponse("gpt-image-2", 400, '{"error":{"message":"Invalid size for gpt-image-2: 99x99"}}')).toBe(false);
    expect(isModelGoneResponse("", 404, OPENAI_CHAT_404)).toBe(false);
  });
});

describe("isAwsModelGoneError", () => {
  const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });
  it("recognises Bedrock and Polly saying the model or engine isn't offered", () => {
    expect(isAwsModelGoneError(awsError("ValidationException", "The provided model identifier is invalid."))).toBe(true);
    expect(isAwsModelGoneError(awsError("ResourceNotFoundException", "Model not found"))).toBe(true);
  });
  it("leaves a voice that lacks the engine, access and throttling errors alone", () => {
    expect(isAwsModelGoneError(awsError("EngineNotSupportedException", "This voice does not support the selected engine"))).toBe(false);
    expect(isAwsModelGoneError(awsError("AccessDeniedException", "not authorized"))).toBe(false);
    expect(isAwsModelGoneError(awsError("ThrottlingException", "slow down"))).toBe(false);
    expect(isAwsModelGoneError(awsError("ValidationException", "Value at 'promptId' failed"))).toBe(false);
    expect(isAwsModelGoneError("nope")).toBe(false);
  });
});

describe("the message people see", () => {
  it("names what isn't working, the provider, and where an admin changes it", () => {
    expect(modelGoneMessage("avatar-image")).toBe(
      "Pictures for roles and agents can't be made right now: OpenAI no longer offers the model this is set to. An admin can change it under Models.",
    );
    expect(modelGoneBody("stt-groq")).toEqual({
      reason: "model_gone",
      slot: "stt-groq",
      message: expect.stringContaining("Groq no longer offers"),
    });
  });

  it("carries the slot and model on the error", () => {
    const err = new ModelGoneError("tts-gemini", "gemini-old-tts");
    expect(err.slotId).toBe("tts-gemini");
    expect(err.model).toBe("gemini-old-tts");
    expect(err.message).toContain("Google Gemini no longer offers");
  });
});
