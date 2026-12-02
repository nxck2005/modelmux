import { describe, expect, test } from "bun:test"
import type { ProfileCatalog } from "../src/contracts.js"
import {
  availabilityFor,
  buildTaskInput,
  nextRevision,
  profileForModel,
  profileRef,
  readRoutedTurn,
  sameModelRef,
  type OpenCodeMessage,
  type OpenCodeModel,
} from "../src/translate.js"

const catalog: ProfileCatalog = {
  profiles: [
    {
      profile_id: "cheap",
      provider: "mock",
      model: "cheap",
      reasoning_effort: "low",
      capabilities: ["text", "tools"],
      rank: 0,
      context_limit: 100_000,
      output_default: 2_048,
      output_max: 4_096,
    },
    {
      profile_id: "hard",
      provider: "mock",
      model: "mock/hard",
      reasoning_effort: "high",
      capabilities: ["text", "tools"],
      rank: 2,
      context_limit: 200_000,
      output_default: 8_192,
      output_max: 16_384,
    },
  ],
}

const models: OpenCodeModel[] = [
  {
    providerID: "mock",
    id: "cheap",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 100_000, output: 4_096 },
    variants: [{ id: "low" }, { id: "high" }],
  },
  {
    providerID: "mock",
    id: "hard",
    capabilities: { tools: false, input: ["text"], output: ["text"] },
    limit: { context: 200_000, output: 16_384 },
    variants: [],
  },
]

describe("model references", () => {
  test("strips a leading provider prefix", () => {
    expect(profileRef(catalog.profiles[1])).toEqual({
      providerID: "mock",
      id: "hard",
      variant: "high",
    })
  })

  test("treats the OpenCode default variant as no variant", () => {
    expect(
      sameModelRef(
        { providerID: "mock", id: "cheap", variant: "default" },
        { providerID: "mock", id: "cheap" },
      ),
    ).toBe(true)
    expect(
      sameModelRef(
        { providerID: "mock", id: "hard", variant: "default" },
        catalog.profiles[1],
      ),
    ).toBe(false)
  })

  test("maps the session model to a profile", () => {
    expect(
      profileForModel(catalog, {
        providerID: "mock",
        id: "hard",
        variant: "high",
      })?.profile_id,
    ).toBe("hard")
    expect(
      profileForModel(catalog, {
        providerID: "mock",
        id: "hard",
        variant: "low",
      }),
    ).toBeNull()
  })
})

describe("availability", () => {
  test("reports capabilities, limits, and variants", () => {
    const result = availabilityFor(catalog, models)
    expect(result).toEqual([
      {
        profile_id: "cheap",
        capabilities: ["text", "tools"],
        reasoning_efforts: ["low", "high"],
        max_output_tokens: 4_096,
        context_limit: 100_000,
        measured_input_tokens: null,
      },
      {
        profile_id: "hard",
        capabilities: ["text"],
        reasoning_efforts: [],
        max_output_tokens: 16_384,
        context_limit: 200_000,
        measured_input_tokens: null,
      },
    ])
  })

  test("skips profiles whose model is not available", () => {
    expect(availabilityFor(catalog, [models[0]])).toHaveLength(1)
  })
})

describe("task input", () => {
  const messages: OpenCodeMessage[] = [
    { type: "user", text: "first" },
    {
      type: "assistant",
      content: [
        { type: "text", text: "reply" },
        {
          type: "tool",
          name: "bash",
          state: {
            status: "completed",
            input: { command: "ls" },
            content: [{ type: "text", text: "file.txt" }],
          },
        },
      ],
    },
    { type: "user", text: "second" },
  ]

  test("adds the pending prompt and includes tool activity", () => {
    const input = buildTaskInput(messages, "third")
    expect(input.messages).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "reply" },
      { role: "tool", text: 'bash({"command":"ls"})\nfile.txt' },
      { role: "user", text: "second" },
      { role: "user", text: "third" },
    ])
    expect(input.messages_omitted).toBe(0)
  })

  test("drops the oldest records and counts omissions", () => {
    const input = buildTaskInput(messages, "third", [], { maxMessages: 2 })
    expect(input.messages).toEqual([
      { role: "user", text: "second" },
      { role: "user", text: "third" },
    ])
    expect(input.messages_omitted).toBe(3)
  })

  test("keeps the pending prompt within the character budget", () => {
    const input = buildTaskInput(
      [
        { type: "user", text: "a".repeat(100) },
        { type: "user", text: "b".repeat(100) },
      ],
      "c".repeat(20),
      [],
      { maxChars: 50 },
    )
    expect(input.messages.at(-1)?.text).toBe("c".repeat(20))
    expect(input.messages_omitted).toBe(2)
  })
})

describe("routed turn metadata", () => {
  const effective = {
    profile_id: "hard",
    provider: "mock",
    model: "mock/hard",
    reasoning_effort: "high",
    output_limit: 8_192,
  }

  test("reads the latest routed user message", () => {
    const messages: OpenCodeMessage[] = [
      {
        type: "user",
        text: "first",
        metadata: {
          modelmux: { decision_id: "d1", revision: 1, effective },
        },
      },
      { type: "assistant", content: [{ type: "text", text: "reply" }] },
      { type: "user", text: "second" },
    ]

    expect(readRoutedTurn(messages)).toEqual({
      decision_id: "d1",
      revision: 1,
      effective,
    })
    expect(nextRevision(messages)).toBe(3)
  })

  test("ignores malformed metadata", () => {
    const messages: OpenCodeMessage[] = [
      {
        type: "user",
        text: "first",
        metadata: { modelmux: { decision_id: "d1" } },
      },
    ]
    expect(readRoutedTurn(messages)).toBeNull()
    expect(nextRevision(messages)).toBe(2)
  })
})
