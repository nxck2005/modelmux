export interface MessageRecord {
  role: string
  text: string
}

export interface ToolRecord {
  name: string
  text: string
}

export interface TaskInput {
  messages: MessageRecord[]
  instructions?: MessageRecord[]
  tools?: ToolRecord[]
  messages_omitted?: number
  instructions_omitted?: number
  tools_omitted?: number
}

export interface EffectiveConfiguration {
  profile_id: string
  provider: string
  model: string
  reasoning_effort: string | null
  output_limit: number | null
}

export interface ProfileAvailability {
  profile_id: string
  capabilities: string[]
  reasoning_efforts?: string[] | null
  max_output_tokens?: number | null
  context_limit?: number | null
  measured_input_tokens?: number | null
}

export type EventKind =
  | "new_user_turn"
  | "tool_continuation"
  | "application_failed"

export interface RoutingRequest {
  request_id: string
  integration_instance_id: string
  session_id: string
  user_turn_id: string
  session_revision: number
  event_kind: EventKind
  task_state?: unknown
  task_input?: TaskInput
  current?: EffectiveConfiguration
  last_applied_decision_id?: string
  available_profiles?: ProfileAvailability[]
  required_capabilities?: string[]
  required_output_tokens?: number
  safe_to_apply_before_generation?: boolean
  history_portable?: boolean
  application_failure_code?: string
  rejected_effective?: EffectiveConfiguration
  recovery_used?: boolean
}

export type RouteAction = "keep" | "switch" | "defer" | "stop"

export interface RouteDecision {
  decision_id: string
  request_id: string
  session_id: string
  user_turn_id: string
  session_revision: number
  action: RouteAction
  target: EffectiveConfiguration | null
  apply_at: "before_next_generation"
  reason_code: string
  matched_rule_id: string | null
  config_digest: string
  observation: unknown
  notify_on_applied: boolean
  elapsed_ms: number | null
}

export type ApplicationStatus = "applied" | "rejected" | "stale" | "cancelled"

export interface ApplicationResult {
  decision_id: string
  session_id: string
  user_turn_id: string
  session_revision: number
  status: ApplicationStatus
  applied?: EffectiveConfiguration | null
  failure_code?: string | null
}

export interface ProfileDescriptor {
  profile_id: string
  provider: string
  model: string
  reasoning_effort: string | null
  capabilities: string[]
  rank: number
  context_limit: number | null
  output_default: number | null
  output_max: number | null
}

export interface ProfileCatalog {
  profiles: ProfileDescriptor[]
}
