import {
  broadcastToWorkspaceParty,
  messageService,
} from "@chatbotx.io/business"
import type { AIAgentModelConfig } from "@chatbotx.io/database/partials"
import type { AttachmentModel } from "@chatbotx.io/database/types"
import { RealtimeEventType } from "@chatbotx.io/partysocket-config"
import {
  getHeavyJobCompletionWaitTimeoutMs,
  getHeavyJobOptions,
  getHeavyQueueEvents,
  HeavyJobAction,
  heavyQueue,
  heavyTranscribeVoiceNoteResultSchema,
  waitForJobCompletionWithRetries,
} from "@chatbotx.io/worker-config"
import { normalizeError } from "universal-error-normalizer"
import { env } from "../../../env"
import { getProviderName } from "../../../lib/ai/reply-model"
import { logger } from "../../../lib/logger"

/** Providers whose models can turn an audio file into text. */
const VOICE_NOTE_PROVIDERS = new Set(["gemini", "openai"])

/** Accepts loosely typed attachments, e.g. from the incoming-message job. */
export function isAudioAttachment(attachment: unknown): boolean {
  if (!attachment || typeof attachment !== "object") {
    return false
  }
  const { fileType, mimeType } = attachment as {
    fileType?: unknown
    mimeType?: unknown
  }
  return (
    fileType === "audio" ||
    (typeof mimeType === "string" &&
      mimeType.toLowerCase().startsWith("audio/"))
  )
}

/**
 * Pick the first agent model that can transcribe audio, keeping the agent's
 * own provider order so the workspace's primary provider is used first.
 */
export function pickVoiceNoteModel(
  models: AIAgentModelConfig[],
): AIAgentModelConfig | undefined {
  return models.find((model) =>
    VOICE_NOTE_PROVIDERS.has(getProviderName(model)),
  )
}

/**
 * Transcribe a contact's voice note and store the text on the message, so the
 * AI agent answers it like a typed message and the inbox shows what was said.
 * Returns null when there is no capable model or transcription fails; the
 * caller then falls back to the generic "unsupported file" prompt.
 */
export async function transcribeTriggerVoiceNote(props: {
  attachment: AttachmentModel
  conversationId: string
  message: { id: string; createdAt: Date }
  models: AIAgentModelConfig[]
  workspaceId: string
}): Promise<string | null> {
  const { attachment, conversationId, message, models, workspaceId } = props
  const providerInfo = pickVoiceNoteModel(models)
  if (!providerInfo) {
    logger.info(
      { conversationId, workspaceId },
      "[voice-note] no agent model can transcribe audio",
    )
    return null
  }

  try {
    const job = await heavyQueue.add(
      HeavyJobAction.transcribeVoiceNote,
      {
        type: HeavyJobAction.transcribeVoiceNote,
        data: {
          workspaceId,
          originPath: attachment.originPath,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.size,
          providerInfo,
        },
      },
      {
        ...getHeavyJobOptions(HeavyJobAction.transcribeVoiceNote),
        jobId: `heavy-voice-note-${attachment.id}`,
      },
    )

    if (!(job && typeof job === "object" && "waitUntilFinished" in job)) {
      throw new Error("Heavy queue did not return a waitable voice note job")
    }

    const rawResult = await waitForJobCompletionWithRetries(
      job,
      heavyQueue,
      getHeavyQueueEvents(),
      getHeavyJobCompletionWaitTimeoutMs(
        HeavyJobAction.transcribeVoiceNote,
        env.HEAVY_JOB_WAIT_TIMEOUT_MS,
      ),
    )
    const transcript = heavyTranscribeVoiceNoteResultSchema
      .parse(rawResult)
      .transcript.trim()
    if (!transcript) {
      return null
    }

    await messageService.updateText({
      id: message.id,
      createdAt: message.createdAt,
      text: transcript,
      workspaceId,
    })

    try {
      broadcastToWorkspaceParty(workspaceId, {
        eventType: RealtimeEventType.messageUpdated,
        data: {
          messageId: message.id,
          newText: transcript,
          removedAttachment: false,
        },
      })
    } catch (err) {
      logger.warn(
        { err: normalizeError(err), conversationId, workspaceId },
        "[voice-note] unable to broadcast the transcript",
      )
    }

    return transcript
  } catch (err) {
    logger.error(
      {
        err: normalizeError(err),
        conversationId,
        provider: getProviderName(providerInfo),
        workspaceId,
      },
      "[voice-note] transcription failed",
    )
    return null
  }
}
