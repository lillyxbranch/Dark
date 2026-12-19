/**
 * Build-time stand-in for the optional `@anthropic-ai/claude-agent-sdk` peer
 * dependency of `@opencode/core`.
 *
 * OpenCode links every provider it ships, including the Claude Agent one, which
 * statically re-exports that SDK. We never use that provider - every model call
 * goes through `subq-alt` - but a bundler still has to resolve the import. The
 * real package is an *optional* peer, so it is normally absent; mapping it here
 * (see tsconfig `paths`) lets `bun build --compile` produce the single binary
 * without pulling Anthropic's SDK into the room.
 */
export {}
