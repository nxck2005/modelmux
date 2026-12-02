import { Plugin } from "@opencode/plugin"
import { ModelmuxClient, ModelmuxError } from "./client.js"
import { ModelmuxRpc, type NoticeVariant } from "./rpc.js"
import {
  availabilityFor,
  buildTaskInput,
  modelId,
  nextRevision,
  normalizeRef,
  readRoutedTurn,
  sameModelRef,
  type OpenCodeMessage,
  type OpenCodeModel,
  type OpenCodeModelRef,
} from "./translate.js"
import type {
  ApplicationResult,
  EffectiveConfiguration,
  MessageRecord,
  RouteDecision,
  RoutingRequest,
} from "./contracts.js"

const DEFAULT_SERVICE_URL = "http://127.0.0.1:8765"
const DEFAULT_TOKEN_ENV = "MODELMUX_SERVICE_TOKEN"

interface PluginOptions {
  serviceUrl: string
  tokenEnv: string
}

interface PromptEvent {
  sessionID: string
  messageID: string
  prompt: { text: string; files?: unknown[] }
  metadata?: Record<string, unknown>
}

interface SessionInfo {
  parentID?: string
  agent?: string
  model?: OpenCodeModelRef
}

interface Pin {
  effective: EffectiveConfiguration
  decisionId: string | null
  turnID: string
  revision: number
  availableProfiles: RoutingRequest["available_profiles"]
  firstRequestSeen: boolean
}

export default Plugin.define({
  id: "modelmux",
  async setup(ctx) {
    const options = readOptions(ctx.options)
    const token = process.env[options.tokenEnv] ?? ""
    let client: ModelmuxClient | null = null
    try {
      client = new ModelmuxClient({
        baseUrl: options.serviceUrl,
        token,
      })
    } catch (error) {
      log("disabled", { reason: errorCode(error) })
    }

    const integrationInstanceID = crypto.randomUUID()
    const pins = new Map<string, Pin>()
    let emitNotice: ((data: {
      message: string
      variant: NoticeVariant
    }) => Promise<void>) | null = null
    try {
      const registration = await ctx.rpc.register(ModelmuxRpc, {})
      emitNotice = (data) => registration.events.emit("notice", data)
    } catch {
      log("rpc_unavailable")
    }

    const notify = async (message: string, variant: NoticeVariant) => {
      try {
        await emitNotice?.({ message, variant })
      } catch {
        log("notice_failed")
      }
    }

    const switchAndVerify = async (
      sessionID: string,
      target: EffectiveConfiguration,
    ): Promise<boolean> => {
      const ref: OpenCodeModelRef = {
        providerID: target.provider,
        id: modelId(target.provider, target.model),
        ...(target.reasoning_effort
          ? { variant: target.reasoning_effort }
          : {}),
      }
      await ctx.session.switchModel({ sessionID, model: ref })
      const session = (await ctx.session.get({
        sessionID,
      })) as unknown as SessionInfo
      return sameModelRef(session.model, target)
    }

    const acknowledge = async (
      request: RoutingRequest,
      decision: RouteDecision,
      applied: EffectiveConfiguration | null,
      status: ApplicationResult["status"],
      failureCode?: string,
    ) => {
      if (!client) return
      const result: ApplicationResult = {
        decision_id: decision.decision_id,
        session_id: request.session_id,
        user_turn_id: request.user_turn_id,
        session_revision: request.session_revision,
        status,
        ...(applied ? { applied } : {}),
        ...(failureCode ? { failure_code: failureCode } : {}),
      }
      try {
        await client.application(result)
      } catch (error) {
        log("application_report_failed", { reason: errorCode(error) })
      }
    }

    const applyDecision = async (
      request: RoutingRequest,
      decision: RouteDecision,
      current: EffectiveConfiguration | undefined,
    ): Promise<EffectiveConfiguration | null> => {
      if (decision.action === "stop") return null
      if (decision.action === "defer") return current ?? null
      if (!decision.target) {
        throw new Error("modelmux decision has no target")
      }
      if (decision.action === "keep") {
        await acknowledge(request, decision, decision.target, "applied")
        return decision.target
      }

      try {
        if (!(await switchAndVerify(request.session_id, decision.target))) {
          throw new Error("modelmux switch was not applied")
        }
        await acknowledge(request, decision, decision.target, "applied")
        return decision.target
      } catch (error) {
        log("apply_failed", {
          decision_id: decision.decision_id,
          profile_id: decision.target.profile_id,
        })
        await acknowledge(
          request,
          decision,
          current ?? null,
          "rejected",
          "apply_failed",
        )
        if (!client) throw error

        const failureRequest: RoutingRequest = {
          request_id: crypto.randomUUID(),
          integration_instance_id: integrationInstanceID,
          session_id: request.session_id,
          user_turn_id: request.user_turn_id,
          session_revision: request.session_revision,
          event_kind: "application_failed",
          ...(current ? { current } : {}),
          rejected_effective: decision.target,
          recovery_used: false,
          ...(request.available_profiles
            ? { available_profiles: request.available_profiles }
            : {}),
          safe_to_apply_before_generation: true,
          history_portable: request.history_portable ?? true,
        }
        const recovery = await client.route(failureRequest)
        if (recovery.action === "switch" && recovery.target) {
          try {
            if (await switchAndVerify(request.session_id, recovery.target)) {
              await acknowledge(
                failureRequest,
                recovery,
                recovery.target,
                "applied",
              )
              return recovery.target
            }
          } catch {
            // The rejection below is the only safe report.
          }
          await acknowledge(
            failureRequest,
            recovery,
            current ?? null,
            "rejected",
            "apply_failed",
          )
        } else if (recovery.action === "keep" && recovery.target) {
          await acknowledge(failureRequest, recovery, recovery.target, "applied")
          return recovery.target
        }
        throw new Error("modelmux could not apply a fallback")
      }
    }

    const routeTurn = async (event: PromptEvent) => {
      if (!client) return
      const session = (await ctx.session.get({
        sessionID: event.sessionID,
      })) as unknown as SessionInfo
      if (session.parentID) return
      if (!event.prompt.text.trim() && !event.prompt.files?.length) return

      const messages = (await ctx.session.context({
        sessionID: event.sessionID,
      })) as unknown as OpenCodeMessage[]
      const lastTurn = readRoutedTurn(messages)
      const sessionRef = normalizeRef(session.model)
      if (lastTurn && sessionRef && !sameModelRef(sessionRef, lastTurn.effective)) {
        log("manual_override", { session_id: event.sessionID })
        return
      }
      const current =
        lastTurn && sameModelRef(sessionRef, lastTurn.effective)
          ? lastTurn.effective
          : undefined
      const revision = nextRevision(messages)
      log("turn", {
        session_id: event.sessionID,
        revision,
        current: current?.profile_id ?? null,
      })
      const instructions = await agentInstructions(ctx, session.agent)
      let available: RoutingRequest["available_profiles"] = undefined
      const request: RoutingRequest = {
        request_id: crypto.randomUUID(),
        integration_instance_id: integrationInstanceID,
        session_id: event.sessionID,
        user_turn_id: event.messageID,
        session_revision: revision,
        event_kind: "new_user_turn",
        task_input: buildTaskInput(messages, event.prompt.text, instructions),
        ...(current ? { current } : {}),
        ...(lastTurn ? { last_applied_decision_id: lastTurn.decision_id } : {}),
        required_capabilities: ["tools"],
        safe_to_apply_before_generation: true,
        history_portable: true,
      }

      let decision: RouteDecision
      try {
        const catalog = await client.profiles()
        const modelOutput = (await ctx.model.list()) as unknown as {
          data: OpenCodeModel[]
        }
        available = availabilityFor(catalog, modelOutput.data)
        request.available_profiles = available
        decision = await client.route(request)
      } catch (error) {
        if (error instanceof ModelmuxError) {
          log("service_unavailable", { code: error.code })
          if (current) {
            pins.set(event.sessionID, {
              effective: current,
              decisionId: null,
              turnID: event.messageID,
              revision,
              availableProfiles: available,
              firstRequestSeen: false,
            })
            return
          }
          await notify(`modelmux unavailable (${error.code})`, "warning")
          throw new Error(`modelmux unavailable (${error.code})`)
        }
        throw error
      }

      log("decision", {
        decision_id: decision.decision_id,
        action: decision.action,
        reason_code: decision.reason_code,
        profile_id: decision.target?.profile_id ?? null,
      })

      let applied: EffectiveConfiguration | null
      try {
        applied = await applyDecision(request, decision, current)
      } catch (error) {
        log("apply_error", {
          decision_id: decision.decision_id,
          reason: errorCode(error),
        })
        await notify("modelmux could not apply a route", "error")
        throw new Error("modelmux could not apply a route")
      }

      if (!applied) {
        await notify(`modelmux stopped: ${decision.reason_code}`, "error")
        throw new Error(`modelmux stopped this turn (${decision.reason_code})`)
      }

      pins.set(event.sessionID, {
        effective: applied,
        decisionId: decision.decision_id,
        turnID: event.messageID,
        revision,
        availableProfiles: available,
        firstRequestSeen: false,
      })
      event.metadata = {
        ...event.metadata,
        modelmux: {
          decision_id: decision.decision_id,
          revision,
          effective: applied,
        },
      }
    }

    await ctx.session.hook("prompt", async (event) => {
      if (!client) return
      await routeTurn(event as unknown as PromptEvent)
    })

    await ctx.session.hook("context", async (event) => {
      if (!client) return
      const pin = pins.get(event.sessionID)
      if (!pin) return
      if (!sameModelRef(event.model as OpenCodeModelRef, pin.effective)) {
        log("context_model_mismatch", { session_id: event.sessionID })
        await notify("modelmux route no longer matches the session model", "error")
        throw new Error("modelmux route mismatch")
      }
      if (!pin.firstRequestSeen) {
        pin.firstRequestSeen = true
      } else if (pin.decisionId) {
        const request: RoutingRequest = {
          request_id: crypto.randomUUID(),
          integration_instance_id: integrationInstanceID,
          session_id: event.sessionID,
          user_turn_id: pin.turnID,
          session_revision: pin.revision,
          event_kind: "tool_continuation",
          current: pin.effective,
          ...(pin.decisionId
            ? { last_applied_decision_id: pin.decisionId }
            : {}),
          ...(pin.availableProfiles
            ? { available_profiles: pin.availableProfiles }
            : {}),
          required_capabilities: ["tools"],
          safe_to_apply_before_generation: false,
          history_portable: true,
        }
        try {
          const decision = await client.route(request)
          if (decision.action === "stop") {
            await notify(`modelmux stopped: ${decision.reason_code}`, "error")
            throw new Error(
              `modelmux stopped this turn (${decision.reason_code})`,
            )
          }
          if (decision.action !== "keep") {
            throw new Error("modelmux tool continuation returned another action")
          }
        } catch (error) {
          if (error instanceof ModelmuxError) {
            log("continuation_unavailable", { code: error.code })
          } else {
            throw error
          }
        }
      }
      if (pin.effective.output_limit !== null) {
        event.options.maxTokens = pin.effective.output_limit
      }
    })

    return () => {
      pins.clear()
    }
  },
})

async function agentInstructions(
  ctx: { agent: { get: (input: { agentID: string }) => Promise<unknown> } },
  agentID: string | undefined,
): Promise<MessageRecord[]> {
  if (!agentID) return []
  try {
    const output = (await ctx.agent.get({ agentID })) as unknown as {
      data?: { system?: unknown; instructions?: unknown }
      system?: unknown
      instructions?: unknown
    }
    const agent = output.data ?? output
    const parts = [agent.system, agent.instructions].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    return parts.length > 0 ? [{ role: "system", text: parts.join("\n\n") }] : []
  } catch {
    return []
  }
}

function readOptions(raw: unknown): PluginOptions {
  if (typeof raw !== "object" || raw === null) {
    return { serviceUrl: DEFAULT_SERVICE_URL, tokenEnv: DEFAULT_TOKEN_ENV }
  }
  const record = raw as Record<string, unknown>
  return {
    serviceUrl:
      typeof record.serviceUrl === "string"
        ? record.serviceUrl
        : DEFAULT_SERVICE_URL,
    tokenEnv:
      typeof record.tokenEnv === "string"
        ? record.tokenEnv
        : DEFAULT_TOKEN_ENV,
  }
}

function log(event: string, fields: Record<string, unknown> = {}) {
  try {
    console.error(`modelmux ${event} ${JSON.stringify(fields)}`)
  } catch {
    // Logging must never affect routing.
  }
}

function errorCode(error: unknown): string {
  return error instanceof ModelmuxError ? error.code : "internal"
}
