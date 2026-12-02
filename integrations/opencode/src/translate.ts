import type {
  EffectiveConfiguration,
  MessageRecord,
  ProfileAvailability,
  ProfileCatalog,
  ProfileDescriptor,
  TaskInput,
} from "./contracts.js"

export interface OpenCodeModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface OpenCodeModel {
  providerID: string
  id: string
  capabilities: {
    tools: boolean
    input: string[]
    output: string[]
  }
  limit: {
    context: number
    output: number
  }
  variants?: { id: string }[]
}

interface ToolState {
  status?: string
  input?: unknown
  content?: Array<{ type: string; text?: string }>
}

interface MessagePart {
  type: string
  text?: string
  name?: string
  state?: ToolState
}

export interface OpenCodeMessage {
  type: string
  text?: string
  metadata?: Record<string, unknown>
  content?: MessagePart[]
}

export interface RoutedTurn {
  decision_id: string
  revision: number
  effective: EffectiveConfiguration
}

const DEFAULT_MAX_MESSAGES = 128
const DEFAULT_MAX_CHARS = 500_000

export function normalizeRef(
  ref: OpenCodeModelRef | null | undefined,
): OpenCodeModelRef | null {
  if (!ref) return null
  const variant =
    !ref.variant || ref.variant === "default" ? undefined : ref.variant
  return variant === undefined
    ? { providerID: ref.providerID, id: ref.id }
    : { providerID: ref.providerID, id: ref.id, variant }
}

export function modelId(provider: string, model: string): string {
  const prefix = `${provider}/`
  return model.startsWith(prefix) ? model.slice(prefix.length) : model
}

export function profileRef(profile: ProfileDescriptor): OpenCodeModelRef {
  const id = modelId(profile.provider, profile.model)
  return profile.reasoning_effort
    ? {
        providerID: profile.provider,
        id,
        variant: profile.reasoning_effort,
      }
    : { providerID: profile.provider, id }
}

type ModelTarget =
  | Pick<EffectiveConfiguration, "provider" | "model" | "reasoning_effort">
  | OpenCodeModelRef

export function sameModelRef(
  left: OpenCodeModelRef | null | undefined,
  right: ModelTarget | null | undefined,
): boolean {
  const a = normalizeRef(left)
  const b =
    right && "providerID" in right
      ? normalizeRef(right)
      : right
        ? normalizeRef({
            providerID: right.provider,
            id: modelId(right.provider, right.model),
            variant: right.reasoning_effort ?? undefined,
          })
        : null
  if (!a || !b) return false
  return (
    a.providerID === b.providerID &&
    a.id === b.id &&
    a.variant === b.variant
  )
}

export function profileForModel(
  catalog: ProfileCatalog,
  ref: OpenCodeModelRef | null | undefined,
): ProfileDescriptor | null {
  const normalized = normalizeRef(ref)
  if (!normalized) return null
  for (const profile of catalog.profiles) {
    if (sameModelRef(normalized, profileRef(profile))) return profile
  }
  return null
}

export function availabilityFor(
  catalog: ProfileCatalog,
  models: readonly OpenCodeModel[],
): ProfileAvailability[] {
  const result: ProfileAvailability[] = []
  for (const profile of catalog.profiles) {
    const ref = profileRef(profile)
    const model = models.find(
      (candidate) =>
        candidate.providerID === ref.providerID && candidate.id === ref.id,
    )
    if (!model) continue
    const capabilities = new Set([
      "text",
      ...model.capabilities.input,
      ...model.capabilities.output,
    ])
    if (model.capabilities.tools) capabilities.add("tools")
    result.push({
      profile_id: profile.profile_id,
      capabilities: [...capabilities],
      reasoning_efforts: model.variants
        ? model.variants.map((variant) => variant.id)
        : null,
      max_output_tokens: model.limit.output,
      context_limit: model.limit.context,
      measured_input_tokens: null,
    })
  }
  return result
}

export function buildTaskInput(
  messages: readonly OpenCodeMessage[],
  promptText: string,
  instructions: readonly MessageRecord[] = [],
  options: { maxMessages?: number; maxChars?: number } = {},
): TaskInput {
  const records: MessageRecord[] = []
  for (const message of messages) {
    records.push(...recordsForMessage(message))
  }
  records.push({ role: "user", text: promptText })

  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  let start = Math.max(0, records.length - maxMessages)
  let total = records
    .slice(start)
    .reduce((sum, record) => sum + record.text.length, 0)
  while (total > maxChars && start < records.length - 1) {
    total -= records[start].text.length
    start += 1
  }

  return {
    messages: records.slice(start),
    ...(instructions.length > 0 ? { instructions: [...instructions] } : {}),
    messages_omitted: start,
  }
}

export function readRoutedTurn(
  messages: readonly OpenCodeMessage[],
): RoutedTurn | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.type !== "user") continue
    const metadata = message.metadata?.modelmux
    if (!isRecord(metadata)) continue
    const decisionId = metadata.decision_id
    const revision = metadata.revision
    const effective = metadata.effective
    if (
      typeof decisionId === "string" &&
      typeof revision === "number" &&
      isEffectiveConfiguration(effective)
    ) {
      return { decision_id: decisionId, revision, effective }
    }
  }
  return null
}

export function nextRevision(messages: readonly OpenCodeMessage[]): number {
  const last = readRoutedTurn(messages)
  const userCount = messages.filter((message) => message.type === "user").length
  return Math.max(last?.revision ?? 0, userCount) + 1
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recordsForMessage(message: OpenCodeMessage): MessageRecord[] {
  if (message.type === "user" && typeof message.text === "string") {
    return [{ role: "user", text: message.text }]
  }
  if (message.type !== "assistant" || !message.content) return []

  const records: MessageRecord[] = []
  const texts: string[] = []
  for (const part of message.content) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text)
    }
  }
  const text = texts.join("\n")
  if (text) records.push({ role: "assistant", text })

  for (const part of message.content) {
    if (part.type !== "tool" || typeof part.name !== "string") continue
    const input = part.state?.input
    const output =
      part.state?.content
        ?.filter((item) => item.type === "text" && typeof item.text === "string")
        .map((item) => item.text ?? "")
        .join("\n") ?? ""
    const inputText = safeJson(input)
    const textParts = [`${part.name}(${inputText})`]
    if (output) textParts.push(output)
    records.push({ role: "tool", text: textParts.join("\n") })
  }
  return records
}

function safeJson(value: unknown): string {
  if (value === undefined) return ""
  try {
    return JSON.stringify(value)
  } catch {
    return "[unserializable]"
  }
}

function isEffectiveConfiguration(
  value: unknown,
): value is EffectiveConfiguration {
  if (!isRecord(value)) return false
  return (
    typeof value.profile_id === "string" &&
    typeof value.provider === "string" &&
    typeof value.model === "string" &&
    (value.reasoning_effort === null ||
      typeof value.reasoning_effort === "string") &&
    (value.output_limit === null || typeof value.output_limit === "number")
  )
}
