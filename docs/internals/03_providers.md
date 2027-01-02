# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota limits as `usage_limit` with the reset time when known. When the provider tells a
  short rate limit apart, keep the ordinary failure class and set `rateLimited` on the event.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
- A captain only talks and coordinates. Leave out T3's general instructions and remove the agent's own
  tools where the provider allows it. Never narrow the modes of the threads it runs.

## Hosted agents

Claude Cloud drives claude.ai/code over an undocumented API using the `claude` CLI's OAuth login.
Treat that login as read-only: refreshing it rotates the refresh token, which can sign the user out
of the CLI. The [credential store](../../packages/provider-claude-cloud/src/server/credentials.ts)
never refreshes or writes, and a disabled provider must not read it at all because the macOS
Keychain can raise a system prompt.

The cloud session outlives T3's provider session. Closing a session, which the idle reaper and
provider switches do, only detaches; the native thread must stay resumable. Thread deletion is the
only path that frees it: it queues a `provider-thread.release` effect for each native thread, and
the [adapter](../../apps/server/src/orchestration-v2/Adapters/ClaudeCloudAdapterV2.ts) archives
the cloud session in `releaseNativeThread`. The effect runs whether or not a session is open.

Worker output carries no turn id, so the adapter attributes it to queued turns in send order. A
re-attach after a restart checks whether the cloud is still running an earlier message and holds
the queue head for it, or that turn's result would complete the next one. A re-attach that fails
for any reason but a gone session keeps the native thread and reports the problem on the next
turn, since falling back to a fresh session would abandon the cloud one.

## Reply editing

Reply editing rewrites the provider's own history, because handoff summaries truncate text and
cannot make an agent believe it said something. For Claude that history is the session
transcript, and a live SDK process keeps the conversation in memory and appends its own copy, so
the [service](../../apps/server/src/orchestration-v2/ReplyEditService.ts) releases the session
before the [adapter](../../apps/server/src/orchestration-v2/Adapters/ClaudeTranscriptEdit.ts)
changes the file. Only the text of one text block may change: thinking blocks are signed, and
tool ids, uuids and the `parentUuid` chain tie lines together. The one-time backup lives in the T3
state dir, never in the provider's config dir. Versions ride on the assistant turn item payload
rather than a new table, since a fork-local migration id would mask a future upstream one.
