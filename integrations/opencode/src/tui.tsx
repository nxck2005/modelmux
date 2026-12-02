import { Plugin } from "@opencode/plugin/tui"
import { ModelmuxRpc, type NoticeVariant } from "./rpc.js"

export default Plugin.define({
  id: "modelmux.tui",
  setup(context) {
    const rpc = context.client.rpc(ModelmuxRpc)
    return rpc.events.on("notice", (event) => {
      const data = event.data as {
        message: string
        variant: NoticeVariant
      }
      context.ui.toast.show({
        title: "modelmux",
        message: data.message,
        variant: data.variant,
        duration: 5000,
      })
    })
  },
})
