import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  broadcastToWorkspaceParty: vi.fn(),
  createReplyModel: vi.fn(),
  generateText: vi.fn(),
  getObject: vi.fn(),
  heavyQueueAdd: vi.fn(),
  transcribe: vi.fn(),
  updateText: vi.fn(),
}))

vi.mock("@chatbotx.io/worker-config", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@chatbotx.io/worker-config")>()
  return {
    ...actual,
    getHeavyQueueEvents: vi.fn(() => ({})),
    heavyQueue: { add: mocks.heavyQueueAdd },
  }
})

vi.mock("@chatbotx.io/business", () => ({
  broadcastToWorkspaceParty: mocks.broadcastToWorkspaceParty,
  messageService: { updateText: mocks.updateText },
}))

vi.mock("@chatbotx.io/filesystem", () => ({
  uploader: { getObject: mocks.getObject },
}))

vi.mock("ai", () => ({
  experimental_transcribe: mocks.transcribe,
  generateText: mocks.generateText,
}))

vi.mock("../src/env", () => ({
  env: { HEAVY_JOB_WAIT_TIMEOUT_MS: 120_000, HEAVY_MAX_AUDIO_BYTES: 1000 },
}))

vi.mock("../src/lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock("../src/lib/ai/reply-model", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/ai/reply-model")>()
  return { ...actual, createReplyModel: mocks.createReplyModel }
})

const { isAudioAttachment, pickVoiceNoteModel, transcribeTriggerVoiceNote } =
  await import("../src/integration/handlers/automated-response/voice-note")
const { transcribeVoiceNote, VOICE_NOTE_TRANSCRIPTION_PROMPT } = await import(
  "../src/heavy/handlers/transcribe-voice-note"
)

const gemini = { provider: "gemini" as const, model: "gemini-3.5-flash" }
const openai = { provider: "openai" as const, model: "gpt-5.4-mini" }
const claude = { provider: "claude" as const, model: "claude-sonnet-4-6" }

const audio = {
  id: "attachment-1",
  fileType: "audio",
  mimeType: "audio/ogg; codecs=opus",
  originPath: "audio/voice.ogg",
  size: 500,
} as unknown as Parameters<typeof transcribeTriggerVoiceNote>[0]["attachment"]

const message = { id: "message-1", createdAt: new Date("2026-12-14T12:00:00Z") }

function queueReturns(result: unknown) {
  mocks.heavyQueueAdd.mockResolvedValue({
    waitUntilFinished: vi.fn().mockResolvedValue(result),
  })
}

describe("voice note helpers", () => {
  test("recognizes audio by file type or mime type", () => {
    expect(isAudioAttachment({ fileType: "audio", mimeType: "" })).toBe(true)
    expect(
      isAudioAttachment({ fileType: "file", mimeType: "audio/mpeg" }),
    ).toBe(true)
    expect(
      isAudioAttachment({ fileType: "image", mimeType: "image/png" }),
    ).toBe(false)
  })

  test("picks the first agent model that can transcribe audio", () => {
    expect(pickVoiceNoteModel([claude, gemini, openai])).toEqual(gemini)
    expect(pickVoiceNoteModel([claude])).toBeUndefined()
  })
})

describe("transcribeTriggerVoiceNote", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test("stores the transcript on the message and broadcasts it", async () => {
    queueReturns({ transcript: "  Quiero una hora el martes  " })

    const result = await transcribeTriggerVoiceNote({
      attachment: audio,
      conversationId: "conversation-1",
      message,
      models: [claude, gemini],
      workspaceId: "workspace-1",
    })

    expect(result).toBe("Quiero una hora el martes")
    expect(mocks.heavyQueueAdd).toHaveBeenCalledWith(
      "transcribeVoiceNote",
      {
        type: "transcribeVoiceNote",
        data: {
          workspaceId: "workspace-1",
          originPath: "audio/voice.ogg",
          mimeType: "audio/ogg; codecs=opus",
          sizeBytes: 500,
          providerInfo: gemini,
        },
      },
      expect.objectContaining({ jobId: "heavy-voice-note-attachment-1" }),
    )
    expect(mocks.updateText).toHaveBeenCalledWith({
      id: "message-1",
      createdAt: message.createdAt,
      text: "Quiero una hora el martes",
      workspaceId: "workspace-1",
    })
    expect(mocks.broadcastToWorkspaceParty).toHaveBeenCalledWith(
      "workspace-1",
      expect.objectContaining({
        data: expect.objectContaining({
          messageId: "message-1",
          newText: "Quiero una hora el martes",
        }),
      }),
    )
  })

  test("returns null without a capable model and never enqueues", async () => {
    const result = await transcribeTriggerVoiceNote({
      attachment: audio,
      conversationId: "conversation-1",
      message,
      models: [claude],
      workspaceId: "workspace-1",
    })

    expect(result).toBeNull()
    expect(mocks.heavyQueueAdd).not.toHaveBeenCalled()
  })

  test("returns null and keeps the message when the transcript is empty", async () => {
    queueReturns({ transcript: "   " })

    const result = await transcribeTriggerVoiceNote({
      attachment: audio,
      conversationId: "conversation-1",
      message,
      models: [gemini],
      workspaceId: "workspace-1",
    })

    expect(result).toBeNull()
    expect(mocks.updateText).not.toHaveBeenCalled()
  })

  test("returns null when the heavy job fails", async () => {
    mocks.heavyQueueAdd.mockRejectedValue(new Error("redis down"))

    const result = await transcribeTriggerVoiceNote({
      attachment: audio,
      conversationId: "conversation-1",
      message,
      models: [gemini],
      workspaceId: "workspace-1",
    })

    expect(result).toBeNull()
    expect(mocks.updateText).not.toHaveBeenCalled()
  })
})

describe("transcribeVoiceNote heavy handler", () => {
  const jobData = {
    workspaceId: "workspace-1",
    originPath: "audio/voice.ogg",
    mimeType: "audio/ogg; codecs=opus",
    sizeBytes: 500,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getObject.mockResolvedValue(Buffer.from("fake-audio"))
  })

  test("sends the audio as a file part to a multimodal model", async () => {
    const model = { id: "gemini-model" }
    mocks.createReplyModel.mockResolvedValue({ model })
    mocks.generateText.mockResolvedValue({ text: " Hola doctor " })

    const result = await transcribeVoiceNote({
      ...jobData,
      providerInfo: gemini,
    })

    expect(result).toEqual({ transcript: "Hola doctor" })
    const call = mocks.generateText.mock.calls[0]?.[0]
    expect(call.model).toBe(model)
    expect(call.messages[0].content).toEqual([
      { type: "text", text: VOICE_NOTE_TRANSCRIPTION_PROMPT },
      { type: "file", data: expect.any(Uint8Array), mediaType: "audio/ogg" },
    ])
    expect(mocks.transcribe).not.toHaveBeenCalled()
  })

  test("uses the OpenAI transcription model for OpenAI agents", async () => {
    const transcriptionModel = { id: "whisper" }
    const transcription = vi.fn(() => transcriptionModel)
    mocks.createReplyModel.mockResolvedValue({
      model: {},
      providerInstance: Object.assign(vi.fn(), { transcription }),
    })
    mocks.transcribe.mockResolvedValue({ text: "Necesito una hora" })

    const result = await transcribeVoiceNote({
      ...jobData,
      providerInfo: openai,
    })

    expect(result).toEqual({ transcript: "Necesito una hora" })
    expect(transcription).toHaveBeenCalledWith("whisper-1")
    expect(mocks.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ model: transcriptionModel }),
    )
    expect(mocks.generateText).not.toHaveBeenCalled()
  })

  test("rejects audio over the size limit without calling the provider", async () => {
    await expect(
      transcribeVoiceNote({
        ...jobData,
        sizeBytes: 5000,
        providerInfo: gemini,
      }),
    ).rejects.toThrow("too large")
    expect(mocks.getObject).not.toHaveBeenCalled()
    expect(mocks.createReplyModel).not.toHaveBeenCalled()
  })

  test("fails when the workspace has no usable integration", async () => {
    mocks.createReplyModel.mockResolvedValue(null)

    await expect(
      transcribeVoiceNote({ ...jobData, providerInfo: gemini }),
    ).rejects.toThrow("not available")
  })
})
