import { describe, expect, test } from "bun:test"
import {
  FrameDecoder,
  RpcRemoteError,
  encodeFrame,
  isRpcRequest,
  makeRpcPeer,
  type RpcChannel,
  type RpcMessage,
} from "../../../src/vigil/body/parts/rpc"

/** One end of an in-memory message pipe. */
const memoryChannel = (): { channel: RpcChannel; other: RpcChannel } => {
  const makeQueue = () => {
    const messages: RpcMessage[] = []
    const waiters: ((message: RpcMessage | null) => void)[] = []
    let closed = false
    return {
      push: (message: RpcMessage | null) => {
        const waiter = waiters.shift()
        if (waiter !== undefined) waiter(message)
        else if (message !== null) messages.push(message)
      },
      next: async (): Promise<RpcMessage | null> => {
        const message = messages.shift()
        if (message !== undefined) return message
        if (closed) return null
        return new Promise((resolve) => waiters.push(resolve))
      },
      close: () => {
        closed = true
        for (const waiter of waiters.splice(0)) waiter(null)
      },
    }
  }

  const toA = makeQueue()
  const toB = makeQueue()
  const end = (incoming: ReturnType<typeof makeQueue>, outgoing: ReturnType<typeof makeQueue>): RpcChannel => ({
    messages: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const message = await incoming.next()
          if (message === null) return
          yield message
        }
      },
    },
    send: async (message) => outgoing.push(message),
    close: () => {
      incoming.close()
      outgoing.close()
    },
  })
  return { channel: end(toA, toB), other: end(toB, toA) }
}

const decodeAll = (frames: readonly Uint8Array[]): RpcMessage[] => {
  const decoder = new FrameDecoder()
  return frames.flatMap((frame) => decoder.push(frame))
}

describe("part host rpc: framing", () => {
  test("reassembles frames split across chunks and keeps message boundaries", () => {
    const first = encodeFrame({ jsonrpc: "2.0", id: 1, method: "part.load", params: { a: 1 } })
    const second = encodeFrame({ jsonrpc: "2.0", method: "sense.emit", params: { text: "a\nb" } })
    const bytes = new Uint8Array([...first, ...second])

    expect(decodeAll([bytes])).toEqual([
      { jsonrpc: "2.0", id: 1, method: "part.load", params: { a: 1 } },
      { jsonrpc: "2.0", method: "sense.emit", params: { text: "a\nb" } },
    ])
    // Every prefix of the stream decodes to the same messages.
    expect(decodeAll([bytes.subarray(0, 7), bytes.subarray(7, 30), bytes.subarray(30)])).toHaveLength(2)
  })

  test("a malformed frame is dropped, not fatal", () => {
    const good = encodeFrame({ jsonrpc: "2.0", method: "ping" })
    const bytes = new TextEncoder().encode(`not json\n${new TextDecoder().decode(good)}`)
    expect(decodeAll([bytes]).map((message) => ("method" in message ? message.method : "?"))).toEqual(["ping"])
  })
})

describe("part host rpc: peer", () => {
  test("a request is answered by the other side and its result returned", async () => {
    const { channel, other } = memoryChannel()
    const host = makeRpcPeer(other, { request: (method, params) => ({ method, params }) })
    const dark = makeRpcPeer(channel)

    const result = await dark.request("part.load", { partId: "part_eye" })
    expect(result).toEqual({ method: "part.load", params: { partId: "part_eye" } })
    dark.close()
    host.close()
  })

  test("a throwing handler rejects the caller with the remote message, never a stack", async () => {
    const { channel, other } = memoryChannel()
    const host = makeRpcPeer(other, {
      request: () => {
        throw new Error("it is a shell, not a sense")
      },
    })
    const dark = makeRpcPeer(channel)

    const failure = await dark.request("part.load").catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(RpcRemoteError)
    expect((failure as RpcRemoteError).message).toBe("it is a shell, not a sense")
    expect((failure as RpcRemoteError).code).toBe(-32603)
    dark.close()
    host.close()
  })

  test("notifications reach the other side, and closing rejects what was pending", async () => {
    const { channel, other } = memoryChannel()
    const heard: string[] = []
    const host = makeRpcPeer(other, { notification: (method) => heard.push(method) })
    const dark = makeRpcPeer(channel)

    dark.notify("sense.stop", { partId: "part_eye" })
    await Bun.sleep(1)
    expect(heard).toEqual(["sense.stop"])

    const pending = dark.request("never.answered")
    dark.close("the host died")
    expect(await pending.catch((cause: Error) => cause.message)).toBe("the host died")
    host.close()
  })
})
