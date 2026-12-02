import { Rpc } from "@opencode/plugin/rpc"

export type NoticeVariant = "info" | "success" | "warning" | "error"

export const ModelmuxRpc = Rpc.define({
  id: "modelmux",
  methods: {},
  events: {
    notice: {
      schema: {
        type: "object",
        properties: {
          message: { type: "string" },
          variant: {
            type: "string",
            enum: ["info", "success", "warning", "error"],
          },
        },
        required: ["message", "variant"],
        additionalProperties: false,
      },
    },
  },
})
