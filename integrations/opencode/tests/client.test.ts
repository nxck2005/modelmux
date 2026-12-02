import { describe, expect, test } from "bun:test"
import applicationResultFixture from "../../../contracts/v1/fixtures/application-result.json"
import profileCatalogFixture from "../../../contracts/v1/fixtures/profile-catalog.json"
import routeDecisionFixture from "../../../contracts/v1/fixtures/routing-decision.json"
import routingRequestFixture from "../../../contracts/v1/fixtures/routing-request.json"
import { ModelmuxClient, ModelmuxError } from "../src/client.js"
import type {
  ApplicationResult,
  RouteDecision,
  RoutingRequest,
} from "../src/contracts.js"

const TOKEN = "test-token"

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("ModelmuxClient", () => {
  test("sends the bearer token and validates profiles", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765/",
      token: TOKEN,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init })
        return response(profileCatalogFixture)
      },
    })

    const catalog = await client.profiles()

    expect(catalog.profiles[0]?.profile_id).toBe("normal")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("http://127.0.0.1:8765/v1/profiles")
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(
      `Bearer ${TOKEN}`,
    )
  })

  test("routes a request and validates the decision", async () => {
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async () => response(routeDecisionFixture),
    })

    const decision = await client.route(
      routingRequestFixture as unknown as RoutingRequest,
    )

    expect(decision.action).toBe("switch")
    expect(decision.target?.profile_id).toBe("cheap")
  })

  test("accepts a task_input request shape", async () => {
    const payload = JSON.parse(
      JSON.stringify(routingRequestFixture),
    ) as Record<string, unknown>
    delete payload.task_state
    payload.task_input = {
      messages: [{ role: "user", text: "do the thing" }],
    }
    payload.required_capabilities = ["tools"]
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async () => response(routeDecisionFixture),
    })

    const decision = await client.route(payload as unknown as RoutingRequest)

    expect(decision.action).toBe("switch")
  })

  test("posts application results", async () => {
    let requestBody = ""
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async (_input, init) => {
        requestBody = String(init?.body)
        return response({ status: "applied" })
      },
    })

    await client.application(
      applicationResultFixture as unknown as ApplicationResult,
    )

    expect(JSON.parse(requestBody).status).toBe("applied")
  })

  test("rejects an invalid response without exposing the body", async () => {
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async () =>
        response({ action: "not-a-real-action", secret: "do-not-leak" }),
    })

    const error = await client
      .route(routingRequestFixture as unknown as RoutingRequest)
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ModelmuxError)
    expect((error as ModelmuxError).code).toBe("invalid_response")
    expect(String(error)).not.toContain("do-not-leak")
  })

  test("maps HTTP errors to a safe code", async () => {
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async () =>
        response({ error: { code: "unauthorized" } }, 401),
    })

    const error = await client.profiles().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ModelmuxError)
    expect((error as ModelmuxError).code).toBe("unauthorized")
    expect((error as ModelmuxError).status).toBe(401)
  })

  test("refuses a non-loopback service URL", () => {
    expect(
      () =>
        new ModelmuxClient({
          baseUrl: "https://example.com",
          token: TOKEN,
        }),
    ).toThrow(ModelmuxError)
  })

  test("refuses an empty token and invalid request", async () => {
    expect(
      () =>
        new ModelmuxClient({
          baseUrl: "http://127.0.0.1:8765",
          token: "",
        }),
    ).toThrow(ModelmuxError)

    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async () => response(routeDecisionFixture),
    })
    const error = await client
      .route({} as RoutingRequest)
      .catch((caught: unknown) => caught)
    expect((error as ModelmuxError).code).toBe("invalid_request")
  })

  test("decision and catalog fixtures satisfy the generated schemas", async () => {
    const client = new ModelmuxClient({
      baseUrl: "http://127.0.0.1:8765",
      token: TOKEN,
      fetchImpl: async (input) =>
        response(
          String(input).endsWith("/v1/profiles")
            ? profileCatalogFixture
            : routeDecisionFixture,
        ),
    })

    expect(await client.profiles()).toBeDefined()
    expect(
      await client.route(
        routingRequestFixture as unknown as RoutingRequest,
      ),
    ).toBeDefined()
  })
})

describe("contract types", () => {
  test("route fixture matches the TypeScript shape", () => {
    const decision = routeDecisionFixture as unknown as RouteDecision
    expect(typeof decision.decision_id).toBe("string")
    expect(decision.target).not.toBeNull()
  })
})
