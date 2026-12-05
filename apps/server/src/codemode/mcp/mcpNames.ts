import { claudeMcpToolNamePart, claudeMcpToolPrefix } from "@t3tools/shared/mcpApp";

/** Where the Claude adapter registers T3's own MCP server; bridging it would let a script call itself. */
export const T3_MCP_SERVER_NAME = "t3-code";

// Names a server key must not take: the host tools, the library's `search`, and our `mcp_servers`.
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "bash",
  "write",
  "edit",
  "view",
  "search",
  "mcp_servers",
]);

/** `tools.<key>` for a server: what Claude shows between `mcp__` and the tool name. */
const serverKey = (name: string): string =>
  claudeMcpToolPrefix(name).slice("mcp__".length, -"__".length);

/** `tools.<server>.<key>` for a tool: what Claude shows after the second `__`. */
const toolKey = claudeMcpToolNamePart;

/**
 * Keys hold only `[A-Za-z0-9_-]`, so no dot can nest a namespace and no raw server name reaches the
 * catalog. Sorted by name first so the same set always maps the same way; an empty key is dropped
 * and a reserved or taken one gets `_mcp`, then `_mcp2`, and so on.
 */
export function keyServers<S extends { readonly name: string }>(
  servers: ReadonlyArray<S>,
): ReadonlyArray<{ readonly key: string; readonly server: S }> {
  const taken = new Set<string>();
  const keyed: Array<{ readonly key: string; readonly server: S }> = [];
  const sorted = servers.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const server of sorted) {
    const base = serverKey(server.name);
    if (base === "") continue;
    let key = base;
    for (let attempt = 1; RESERVED_KEYS.has(key) || taken.has(key); attempt += 1) {
      key = `${base}_mcp${attempt === 1 ? "" : attempt}`;
    }
    taken.add(key);
    keyed.push({ key, server });
  }
  return keyed;
}

/**
 * Tools whose key is unique within the server. A key two tools share is ambiguous in Claude too
 * (`mcpApps.callTool` refuses it), so every tool of that key is dropped and counted.
 */
export function keyTools<T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
): {
  readonly keyed: ReadonlyArray<{ readonly key: string; readonly tool: T }>;
  readonly ambiguous: number;
} {
  const counts = new Map<string, number>();
  const withKeys = tools.map((tool) => ({ key: toolKey(tool.name), tool }));
  for (const { key } of withKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
  const keyed = withKeys.filter(({ key }) => key !== "" && counts.get(key) === 1);
  return { keyed, ambiguous: withKeys.length - keyed.length };
}
