/**
 * Framed JSON-RPC 2.0 between Dark and a part host.
 *
 * The host speaks over dedicated file descriptors, never stdout: each frame
 * is one JSON document followed by a newline, so a part's own output can never
 * be mistaken for protocol. This module is deliberately free of Effect and of
 * any host knowledge - the worker and the supervisor both use the same codec.
 */

export type RpcId = number

export interface RpcRequest {
  readonly jsonrpc: "2.0"
  readonly id: RpcId
  readonly method: string
  readonly params?: unknown
}

export interface RpcNotification {
  readonly jsonrpc: "2.0"
  readonly method: string
  readonly params?: unknown
}

export interface RpcErrorShape {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface RpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: RpcId
  readonly result?: unknown
  readonly error?: RpcErrorShape
}

export type RpcMessage = RpcRequest | RpcNotification | RpcResponse

export const isRpcResponse = (message: RpcMessage): message is RpcResponse =>
  "id" in message && ("result" in message || "error" in message)

export const isRpcRequest = (message: RpcMessage): message is RpcRequest =>
  "id" in message && "method" in message

/** The standard error codes this protocol uses. */
export const RPC_ERRORS = {
  refused: -32001,
  internal: -32603,
  methodNotFound: -32601,
} as const

export class RpcRemoteError extends Error {
  readonly code: number
  constructor(error: RpcErrorShape) {
    super(error.message)
    this.name = "RpcRemoteError"
    this.code = error.code
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** One message, framed: JSON followed by a newline. */
export const encodeFrame = (message: RpcMessage): Uint8Array =>
  encoder.encode(`${JSON.stringify(message)}\n`)

/** Incremental newline-delimited JSON decoder: arbitrary chunks in, whole messages out. */
export class FrameDecoder {
  private buffer = ""

  push(chunk: Uint8Array): RpcMessage[] {
    this.buffer += decoder.decode(chunk, { stream: true })
    const messages: RpcMessage[] = []
    let newline = this.buffer.indexOf("\n")
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) {
        try {
          messages.push(JSON.parse(line) as RpcMessage)
        } catch {
          // A malformed frame is dropped: one bad message never kills the channel.
        }
      }
      newline = this.buffer.indexOf("\n")
    }
    return messages
  }
}

/** Decode a byte stream of frames into messages as they arrive. */
export async function* framesOf(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<RpcMessage> {
  const frameDecoder = new FrameDecoder()
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    for (const message of frameDecoder.push(chunk)) yield message
  }
}

/** A message pipe: what the peer needs, and nothing about where it came from. */
export interface RpcChannel {
  readonly messages: AsyncIterable<RpcMessage>
  readonly send: (message: RpcMessage) => Promise<void>
  readonly close: () => void
}

/**
 * A channel over two raw file descriptors: read frames from `readFd`, write
 * frames to `writeFd`. Both sides of the host use this, so the worker and the
 * supervisor can never disagree about framing.
 */
export const fdChannel = (readFd: number, writeFd: number): RpcChannel => {
  const writer = Bun.file(writeFd).writer()
  let closed = false
  // Writes are serialized: the FileSink is not safe for interleaved frames.
  let tail: Promise<void> = Promise.resolve()

  return {
    messages: framesOf(Bun.file(readFd).stream()),
    send: (message) => {
      const next = tail.then(async () => {
        if (closed) throw new Error("rpc channel is closed")
        writer.write(encodeFrame(message))
        await writer.flush()
      })
      tail = next.catch(() => {})
      return next
    },
    close: () => {
      if (closed) return
      closed = true
      try {
        writer.end()
      } catch {
        // already gone
      }
    },
  }
}

export interface RpcHandlers {
  /** Answer a request from the other side; a thrown error becomes a JSON-RPC error. */
  readonly request?: (method: string, params: unknown) => unknown | Promise<unknown>
  /** Receive a notification from the other side. */
  readonly notification?: (method: string, params: unknown) => void
  /** The channel ended; the reason is for logs, never for Vigil. */
  readonly onClose?: (reason: string) => void
}

export interface RpcPeer {
  readonly request: (method: string, params?: unknown) => Promise<unknown>
  readonly notify: (method: string, params?: unknown) => void
  /** Resolves with the reason the channel ended. */
  readonly closed: Promise<string>
  readonly close: (reason?: string) => void
}

/** A JSON-RPC peer over any channel: correlation ids, requests, notifications. */
export const makeRpcPeer = (channel: RpcChannel, handlers: RpcHandlers = {}): RpcPeer => {
  let nextId = 1
  let finished = false
  const pending = new Map<RpcId, { resolve: (value: unknown) => void; reject: (cause: Error) => void }>()
  let settleClosed: (reason: string) => void = () => {}
  const closed = new Promise<string>((resolve) => {
    settleClosed = resolve
  })

  const finish = (reason: string): void => {
    if (finished) return
    finished = true
    for (const waiter of pending.values()) waiter.reject(new Error(reason))
    pending.clear()
    channel.close()
    settleClosed(reason)
    handlers.onClose?.(reason)
  }

  void (async () => {
    try {
      for await (const message of channel.messages) {
        if (isRpcResponse(message)) {
          const waiter = pending.get(message.id)
          if (waiter === undefined) continue
          pending.delete(message.id)
          if (message.error !== undefined) waiter.reject(new RpcRemoteError(message.error))
          else waiter.resolve(message.result)
          continue
        }
        if (isRpcRequest(message)) {
          try {
            const result = await handlers.request?.(message.method, message.params)
            await channel.send({ jsonrpc: "2.0", id: message.id, result })
          } catch (cause) {
            const code = (cause as { rpcCode?: unknown } | null)?.rpcCode
            await channel.send({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: typeof code === "number" ? code : RPC_ERRORS.internal,
                message: cause instanceof Error ? cause.message : String(cause),
              },
            })
          }
          continue
        }
        handlers.notification?.(message.method, message.params)
      }
      finish("the part host channel closed")
    } catch (cause) {
      finish(cause instanceof Error ? cause.message : String(cause))
    }
  })()

  return {
    request: (method, params) => {
      if (finished) return Promise.reject(new Error("the part host channel is closed"))
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        channel.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }).catch((cause) => {
          pending.delete(id)
          reject(cause instanceof Error ? cause : new Error(String(cause)))
        })
      })
    },
    notify: (method, params) => {
      if (finished) return
      void channel.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }).catch(() => {})
    },
    closed,
    close: (reason = "closed") => finish(reason),
  }
}
