import Ajv2020, { type ValidateFunction } from "ajv/dist/2020"
import applicationResultSchema from "../../../contracts/v1/application-result.schema.json"
import profileCatalogSchema from "../../../contracts/v1/profile-catalog.schema.json"
import routeDecisionSchema from "../../../contracts/v1/routing-decision.schema.json"
import routingRequestSchema from "../../../contracts/v1/routing-request.schema.json"
import type {
  ApplicationResult,
  ProfileCatalog,
  RouteDecision,
  RoutingRequest,
} from "./contracts.js"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])
const ajv = new Ajv2020({ allErrors: true, strict: false })

const validateRequest = ajv.compile(routingRequestSchema as object)
const validateDecision = ajv.compile(routeDecisionSchema as object)
const validateApplication = ajv.compile(applicationResultSchema as object)
const validateCatalog = ajv.compile(profileCatalogSchema as object)

export class ModelmuxError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, status?: number) {
    super(`modelmux: ${code}`)
    this.name = "ModelmuxError"
    this.code = code
    this.status = status
  }
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export interface ModelmuxClientOptions {
  baseUrl: string
  token: string
  timeoutMs?: number
  fetchImpl?: FetchLike
}

export class ModelmuxClient {
  readonly baseUrl: string
  private readonly token: string
  private readonly timeoutMs: number
  private readonly fetchImpl: FetchLike

  constructor(options: ModelmuxClientOptions) {
    if (!options.token) throw new ModelmuxError("missing_token")
    const url = new URL(options.baseUrl)
    const host = url.hostname.replace(/^\[|\]$/g, "")
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new ModelmuxError("non_loopback_service")
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ModelmuxError("invalid_service_url")
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 5_000
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async route(request: RoutingRequest): Promise<RouteDecision> {
    check(validateRequest, request, "invalid_request")
    const payload = await this.request("/v1/route", {
      method: "POST",
      body: JSON.stringify(request),
    })
    return check<RouteDecision>(validateDecision, payload, "invalid_response")
  }

  async profiles(): Promise<ProfileCatalog> {
    const payload = await this.request("/v1/profiles", { method: "GET" })
    return check<ProfileCatalog>(validateCatalog, payload, "invalid_response")
  }

  async application(result: ApplicationResult): Promise<void> {
    check(validateApplication, result, "invalid_application")
    await this.request("/v1/applications", {
      method: "POST",
      body: JSON.stringify(result),
    })
  }

  private async request(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    const forwardAbort = () => controller.abort()
    signal?.addEventListener("abort", forwardAbort, { once: true })
    if (signal?.aborted) controller.abort()

    try {
      const headers = new Headers(init.headers)
      headers.set("authorization", `Bearer ${this.token}`)
      if (init.body !== undefined) {
        headers.set("content-type", "application/json")
      }
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new ModelmuxError(await errorCode(response), response.status)
      }
      try {
        return await response.json()
      } catch {
        throw new ModelmuxError("invalid_response", response.status)
      }
    } catch (error) {
      if (error instanceof ModelmuxError) throw error
      if (timedOut) throw new ModelmuxError("timeout")
      if (signal?.aborted) throw new ModelmuxError("cancelled")
      throw new ModelmuxError("unreachable")
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", forwardAbort)
    }
  }
}

function check<T>(
  validate: ValidateFunction,
  payload: unknown,
  code: string,
): T {
  if (!validate(payload)) throw new ModelmuxError(code)
  return payload as T
}

async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as unknown
    if (isRecord(body) && isRecord(body.error)) {
      const code = body.error.code
      if (typeof code === "string" && code.length <= 64) return code
    }
  } catch {
    // The response body is intentionally not surfaced.
  }
  return "http_error"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
