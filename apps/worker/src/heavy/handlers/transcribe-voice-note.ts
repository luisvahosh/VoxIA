import { aiTimeouts } from "@chatbotx.io/ai"
import { uploader } from "@chatbotx.io/filesystem"
import type {
  HeavyJobTranscribeVoiceNote,
  HeavyTranscribeVoiceNoteResultData,
} from "@chatbotx.io/worker-config"
import { generateText, experimental_transcribe as transcribe } from "ai"
import { UnrecoverableError } from "bullmq"
import { env } from "../../env"
import { createReplyModel, getProviderName } from "../../lib/ai/reply-model"

const OPENAI_TRANSCRIPTION_MODEL = "whisper-1"
const VOICE_NOTE_MAX_OUTPUT_TOKENS = 2000

export const VOICE_NOTE_TRANSCRIPTION_PROMPT = [
  "Transcribe this voice message word for word, in the language it is spoken.",
  "Return only the transcription, without quotes, labels, timestamps or comments.",
  "If there is no intelligible speech, return an empty response.",
].join("\n")

/** WhatsApp sends "audio/ogg; codecs=opus"; providers expect the bare type. */
export function normalizeAudioMimeType(mimeType: string): string {
  return mimeType.toLowerCase().split(";")[0]?.trim() || "audio/ogg"
}

export async function transcribeVoiceNote(
  data: HeavyJobTranscribeVoiceNote["data"],
): Promise<HeavyTranscribeVoiceNoteResultData> {
  if (data.sizeBytes > env.HEAVY_MAX_AUDIO_BYTES) {
    throw new UnrecoverableError("Voice note is too large to transcribe")
  }

  const audio = await uploader.getObject(data.originPath)
  if (audio.byteLength > env.HEAVY_MAX_AUDIO_BYTES) {
    throw new UnrecoverableError("Voice note is too large to transcribe")
  }

  const modelConfig = await createReplyModel({
    providerInfo: data.providerInfo,
    workspaceId: data.workspaceId,
  })
  if (!modelConfig) {
    throw new UnrecoverableError(
      "Voice note transcription model is not available",
    )
  }

  const mediaType = normalizeAudioMimeType(data.mimeType)
  const abortSignal = AbortSignal.timeout(aiTimeouts.aiStep)

  // OpenAI chat models do not take audio input; use its transcription model.
  const providerInstance = modelConfig.providerInstance
  if (
    getProviderName(data.providerInfo) === "openai" &&
    providerInstance &&
    "transcription" in providerInstance
  ) {
    const result = await transcribe({
      model: providerInstance.transcription(OPENAI_TRANSCRIPTION_MODEL),
      audio: new Uint8Array(audio),
      abortSignal,
    })
    return { transcript: result.text.trim() }
  }

  // Multimodal models (e.g. Gemini) listen to the audio directly.
  const result = await generateText({
    model: modelConfig.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: VOICE_NOTE_TRANSCRIPTION_PROMPT },
          { type: "file", data: new Uint8Array(audio), mediaType },
        ],
      },
    ],
    maxOutputTokens: VOICE_NOTE_MAX_OUTPUT_TOKENS,
    temperature: 0,
    abortSignal,
  })

  return { transcript: result.text.trim() }
}
