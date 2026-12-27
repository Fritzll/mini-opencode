import { randomBytes } from "node:crypto"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"

const CONNECT_TIMEOUT = 15_000
const CALL_TIMEOUT = 60_000
const MAX_TOOL_OUTPUT = 50_000
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

export class McpConnectionError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** One connection per chat. Credentials and protocol state live only in memory. */
export class McpConnections {
  #connections = new Map()

  get(sessionID) {
    const connection = this.#connections.get(sessionID)
    if (!connection) return null
    return {
      name: connection.name,
      connected: connection.ready,
      tools: connection.tools.map(({ mcp }) => mcp.tool),
    }
  }

  tools(sessionID) {
    return this.#connections.get(sessionID)?.tools ?? []
  }

  async connect(sessionID, { url, token }) {
    const endpoint = validateEndpoint(url, token)
    if (this.#connections.has(sessionID)) {
      throw new McpConnectionError("Disconnect the current MCP server first.", 409)
    }
    const client = new Client({ name: "mini-opencode", version: "0.2.0" }, { versionNegotiation: { mode: "auto" } })
    const transport = new StreamableHTTPClientTransport(endpoint, {
      authProvider: token ? { token: async () => token } : undefined,
      requestInit: { redirect: "error" },
      fetch: (input, init) => {
        if (init?.method !== "DELETE") return fetch(input, init)
        const timeout = AbortSignal.timeout(2_000)
        return fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout })
      },
    })
    const controller = new AbortController()
    const connection = { client, transport, controller, name: endpoint.hostname, tools: [], ready: false }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CONNECT_TIMEOUT)])
    this.#connections.set(sessionID, connection)
    try {
      await client.connect(transport, { signal, timeout: CONNECT_TIMEOUT })
      connection.name = client.getServerVersion()?.name || endpoint.hostname
      if (client.getServerCapabilities()?.tools) {
        const { tools } = await client.listTools(undefined, { signal, timeout: CONNECT_TIMEOUT })
        const namespace = randomBytes(6).toString("hex")
        connection.tools = tools.map((tool, index) => makeTool(connection, tool, `${namespace}_${index}`))
      }
      signal.throwIfAborted()
      connection.ready = true
      return this.get(sessionID)
    } catch (error) {
      if (this.#connections.get(sessionID) === connection) this.#connections.delete(sessionID)
      await client.close().catch(() => {})
      throw new McpConnectionError(connectionError(error, signal), 502)
    }
  }

  async disconnect(sessionID) {
    const connection = this.#connections.get(sessionID)
    if (!connection) return
    this.#connections.delete(sessionID)
    connection.controller.abort()
    try {
      if (connection.ready) await connection.transport.terminateSession()
    } catch {
      // The remote server may have closed the session or may not support termination.
    } finally {
      await connection.client.close()
    }
  }

  async close() {
    await Promise.allSettled([...this.#connections.keys()].map((id) => this.disconnect(id)))
  }
}

function validateEndpoint(value, token) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new McpConnectionError("Enter a valid MCP server URL.")
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new McpConnectionError("Use an HTTP or HTTPS MCP URL without a username, password, or fragment.")
  }
  if (token && url.protocol !== "https:" && !LOCAL_HOSTS.has(url.hostname)) {
    throw new McpConnectionError("Use HTTPS to send an access token to a remote MCP server.")
  }
  return url
}

function connectionError(error, signal) {
  if (signal.aborted) return signal.reason?.name === "TimeoutError" ? "MCP connection timed out." : "MCP connection canceled."
  if (error?.name === "UnauthorizedError" || error?.status === 401 || error?.statusCode === 401) {
    return "The MCP server requires a valid access token."
  }
  return "Could not connect to the MCP server. Check the Streamable HTTP endpoint and access token."
}

function makeTool(connection, tool, suffix) {
  const label = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40)
  return {
    name: `mcp_${label}_${suffix}`,
    description: tool.description || `${tool.name} from ${connection.name}.`,
    parameters: tool.inputSchema,
    permission: "ask",
    mcp: { server: connection.name, tool: tool.name },
    async execute(args, { signal }) {
      connection.controller.signal.throwIfAborted()
      const result = await connection.client.callTool({ name: tool.name, arguments: args }, {
        signal: signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal,
        timeout: CALL_TIMEOUT,
      })
      const text = formatResult(result)
      if (result.isError) throw new Error(text)
      return text
    },
  }
}

function formatResult(result) {
  const text = result.content?.map((item) => {
    if (item.type === "text") return item.text
    if (item.type === "resource" && "text" in item.resource) return item.resource.text
    if (item.type === "resource_link") return `${item.name}: ${item.uri}`
    return `[MCP returned ${item.type} content]`
  }).join("\n")
  const output = text || (result.structuredContent ? JSON.stringify(result.structuredContent) : "MCP tool returned no text.")
  return output.length > MAX_TOOL_OUTPUT ? output.slice(0, MAX_TOOL_OUTPUT) + "\n[MCP output truncated]" : output
}
