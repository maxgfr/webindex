import { brand } from "../brand.js";
import {
  ANNOTATIONS_SINCE,
  DEFAULT_MAX_RESPONSE_BYTES,
  LATEST_PROTOCOL,
  PROGRESS_MESSAGE_SINCE,
  RICH_TOOLS_SINCE,
  capResponse,
  negotiateProtocol,
  structuredContentFor,
  validateArgs,
  type CapAdvice,
  type JsonSchema,
  type ProtocolVersion,
} from "./protocol.js";
import { redactUrls } from "../redact.js";
import { listResources, readResource, ResourceError } from "./resources.js";

// The JSON-RPC layer, with no idea how the bytes arrive. stdio.ts frames it in
// newline-delimited JSON, http.ts in request bodies; both call `handle`.
//
// Responses go out through a `send` callback rather than a return value. That
// is not decoration: it is what lets a transport put progress notifications on
// the same stream as the answer (stdio frames, an SSE response), or drop them
// where there is no stream to carry them (a plain JSON response).
//
// ── What the engine owns, and what it does not ──────────────────────────────
//
// Everything protocol-shaped lives here: version negotiation, the notification
// vs request split, cancellation, argument validation against a declared
// schema, response capping, the error taxonomy, and the exact line between a
// JSON-RPC error and an `isError` tool result.
//
// What the engine cannot know is WHICH tools exist. Every consumer exposes its
// own — different names, different schemas, different handlers. So the consumer
// passes an McpAdapter and keeps its tools, handlers and prompts; this file
// keeps the protocol.

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * What a client may assume about a tool (MCP 2025-03-26 on). Hints, not
 * guarantees — a client decides from them whether a call needs confirmation.
 */
export interface ToolAnnotations {
  /** A display name; the server fills it from ToolDecl.title when absent. */
  title?: string;
  /** Changes nothing in its environment. */
  readOnlyHint?: boolean;
  /** May destroy or overwrite something (meaningful only when not read-only). */
  destructiveHint?: boolean;
  /** Calling it again with the same arguments has no further effect. */
  idempotentHint?: boolean;
  /** Reaches an open world — the web, a remote API — rather than a closed one. */
  openWorldHint?: boolean;
  [hint: string]: boolean | string | undefined;
}

export interface ToolDecl {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  title?: string;
  outputSchema?: JsonSchema;
  annotations?: ToolAnnotations;
}

export interface PromptDecl {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface PromptResult {
  description?: string;
  messages: { role: string; content: { type: string; text: string } }[];
}

/** What a tool handler gives back: text for the model, plus an optional artifact path. */
export interface ToolOutcome {
  text: string;
  artifact?: string;
  /**
   * Images sent after the text as `image` content blocks (a screenshot).
   * The response cap measures the text only: a tool bounds its own images.
   */
  images?: { /** base64 */ data: string; mimeType: string }[];
}

/**
 * Thrown for anything the caller can fix by calling again differently. The
 * server turns it into an `isError` tool result, never a JSON-RPC error: the
 * tool ran, the request was wrong or the world didn't cooperate.
 *
 * Lives here rather than in each skill so the distinction is decided in ONE
 * place. Conflating a tool failure with a protocol error hides a client bug
 * inside a model-readable result the model then tries to reason around.
 */
export class ToolError extends Error {}

/** Malformed domain arguments discovered by a tool handler. */
export class InvalidParamsError extends Error {}

/** Thrown for an unknown prompt or a missing required argument. A client bug. */
export class PromptError extends Error {}

/**
 * What the server hands a tool call besides its arguments.
 *
 * Dropping a cancelled call's answer is not cancelling it: the fetch, the crawl
 * or the search went on to its own budget for a client that had moved on. The
 * signal is how the work itself stops — pass it to whatever takes one.
 */
export interface ToolCallContext {
  /** Aborted by the client's notifications/cancelled, or when the transport loses the request. */
  signal: AbortSignal;
  /**
   * Report how far the call has got. A no-op unless the client asked with
   * `_meta.progressToken`; a value that does not move forward is dropped, as
   * the spec requires progress to increase.
   */
  progress(progress: number, total?: number, message?: string): void;
}

/** How a transport hands one message to the server, beyond the message itself. */
export interface HandleOptions {
  /** The transport lost the request — an HTTP client hung up. Aborts the tool's signal. */
  signal?: AbortSignal;
  /**
   * Where notifications about this request (progress) go. Defaults to `send`;
   * a batch collects its replies in `send`, so it names the stream here.
   */
  notify?: (out: JsonRpcMessage) => void;
}

/**
 * The skill half of the server. Everything the engine cannot know.
 *
 * `listTools` takes the negotiated protocol version because tool declarations
 * are version-gated: annotations and output schemas only exist from certain
 * revisions onward, and advertising them to an older client is a spec
 * violation.
 */
export interface McpAdapter {
  /** Version reported in `serverInfo`. The skill's, not the engine's. */
  version: string;
  listTools(protocol: ProtocolVersion): ToolDecl[];
  callTool(name: string, args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolOutcome>;
  /**
   * Per-tool advice for narrowing an oversized request. The engine detects the
   * overflow; only the skill knows which argument makes the result smaller.
   */
  capAdvice?: CapAdvice;
  /**
   * The tools this adapter already runs one at a time on its own (the browser
   * tools, behind their run lock). They take none of the server's slots: held
   * while queued on that lock, four of them kept every other tool waiting.
   */
  serialized?(name: string): boolean;
  /** Omit to advertise no prompts; the capability is declared either way. */
  prompts?: PromptDecl[];
  getPrompt?(name: string, args: Record<string, unknown>): PromptResult;
}

export interface ServerOptions {
  maxResponseBytes?: number;
  /** Defaults to the brand name. */
  serverName?: string;
  // Where to look for the skill payload (SKILL.md + references/). Injectable
  // for tests; in production resources.ts finds it from its own module path.
  skillDir?: string;
}

export const ERR_INVALID_REQUEST = -32600;
export const ERR_METHOD_NOT_FOUND = -32601;
export const ERR_INVALID_PARAMS = -32602;
export const ERR_INTERNAL = -32603;

export interface McpServer {
  // Handle one message. `send` is called zero times for a notification, once
  // for a request (progress notifications aside — see HandleOptions.notify).
  // Never throws.
  handle(msg: JsonRpcMessage, send: (out: JsonRpcMessage) => void, opts?: HandleOptions): Promise<void>;
  // The version agreed during `initialize`. The HTTP transport overrides it per
  // request from the MCP-Protocol-Version header, since it has no session.
  protocolVersion(): ProtocolVersion;
  setProtocolVersion(v: ProtocolVersion): void;
  tools(): ToolDecl[];
}

export function createServer(adapter: McpAdapter, opts: ServerOptions = {}): McpServer {
  const serverInfo = { name: opts.serverName ?? brand().name, version: adapter.version };
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  // Until a client says otherwise, assume the newest. `initialize` replaces it.
  let protocol: ProtocolVersion = LATEST_PROTOCOL;
  // Only active requests can be cancelled. Keep the original identifier type:
  // numeric 7 and string "7" name different JSON-RPC requests.
  const active = new Map<string | number, ActiveRequest>();

  const listTools = () => adapter.listTools(protocol).map((decl) => forRevision(decl, protocol));
  const prompts = () => adapter.prompts ?? [];

  async function handle(msg: JsonRpcMessage, send: (out: JsonRpcMessage) => void, handleOpts: HandleOptions = {}): Promise<void> {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      send({ jsonrpc: "2.0", id: null, error: { code: ERR_INVALID_REQUEST, message: "invalid request: expected a JSON-RPC object" } });
      return;
    }

    // A response is addressed to whoever sent the request, and this server
    // sends none. Answering it — "method not found" under the same id — reached
    // the client as the reply to ITS OWN request of that id.
    if (msg.method === undefined && ("result" in msg || "error" in msg)) return;

    // JSON-RPC ids are strings or numbers. Echoing `true` or an object back is
    // not a response any client can match, so the error goes out under null.
    if (msg.id !== undefined && msg.id !== null && typeof msg.id !== "string" && typeof msg.id !== "number") {
      send({ jsonrpc: "2.0", id: null, error: { code: ERR_INVALID_REQUEST, message: "invalid request: `id` must be a string or a number" } });
      return;
    }

    // MCP forbids a null id. Read as a notification, `{"id":null,"method":"ping"}`
    // was never answered, and its sender waited for good. A notification that
    // carries one is still read as the notification it is.
    if (msg.id === null && typeof msg.method === "string" && !msg.method.startsWith("notifications/")) {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: ERR_INVALID_REQUEST, message: "invalid request: `id` must not be null — omit it to send a notification" },
      });
      return;
    }

    // A message with no id is a notification: act on it, answer nothing.
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === "notifications/cancelled") {
        const target = msg.params?.requestId;
        if (typeof target === "string" || typeof target === "number") active.get(target)?.cancel();
      }
      return;
    }
    const id = msg.id;
    const controller = new AbortController();
    const request: ActiveRequest = {
      cancelled: false,
      answered: false,
      cancel() {
        request.cancelled = true;
        controller.abort();
      },
    };
    active.set(id, request);
    // Linked by hand: AbortSignal.any is Node 20, and the bundle runs on 18.
    const lost = handleOpts.signal;
    const onLost = () => request.cancel();
    if (lost?.aborted) request.cancel();
    else lost?.addEventListener("abort", onLost, { once: true });

    const reply = (out: Omit<JsonRpcMessage, "jsonrpc" | "id">) => {
      // A cancelled request is dropped on the floor — answering it after the
      // client moved on is exactly what the notification asks us not to do.
      if (request.cancelled) return;
      request.answered = true;
      send({ jsonrpc: "2.0", id, ...out });
    };

    // Progress goes only to a request that asked for it, only forward, and
    // never after its answer or its cancellation.
    const token = (msg.params?._meta as Record<string, unknown> | undefined)?.progressToken;
    const notify = handleOpts.notify ?? send;
    let last = Number.NEGATIVE_INFINITY;
    const progress = (value: number, total?: number, message?: string): void => {
      if ((typeof token !== "string" && typeof token !== "number") || request.cancelled || request.answered) return;
      if (!Number.isFinite(value) || value <= last) return;
      last = value;
      const params: Record<string, unknown> = { progressToken: token, progress: value };
      if (total !== undefined && Number.isFinite(total)) params.total = total;
      // `message` arrived in 2025-03-26.
      if (message && protocol >= PROGRESS_MESSAGE_SINCE) params.message = message;
      notify({ jsonrpc: "2.0", method: "notifications/progress", params });
    };
    const context: ToolCallContext = { signal: controller.signal, progress };

    try {
      if (typeof msg.method !== "string") {
        reply({ error: { code: ERR_INVALID_REQUEST, message: "invalid request: no `method`" } });
        return;
      }
      switch (msg.method) {
        case "initialize": {
          protocol = negotiateProtocol(msg.params?.protocolVersion);
          reply({
            result: {
              protocolVersion: protocol,
              // Three primitives, because a skill is three things: the engine
              // (tools), the method (prompts) and the documentation the method
              // refers to (resources). A client given only the first has to
              // invent the other two.
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo,
            },
          });
          return;
        }
        case "ping":
          reply({ result: {} });
          return;
        case "tools/list":
          reply({ result: { tools: listTools() } });
          return;
        case "tools/call":
          await handleToolCall(msg, reply, context);
          return;
        case "resources/list":
          reply({ result: { resources: listResources(opts.skillDir) } });
          return;
        // Part of the resources capability declared above; every resource is
        // a fixed document, so there are no templates to offer.
        case "resources/templates/list":
          reply({ result: { resourceTemplates: [] } });
          return;
        case "resources/read": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          if (!uri) {
            reply({ error: { code: ERR_INVALID_PARAMS, message: "`uri` is required" } });
            return;
          }
          try {
            reply({ result: { contents: [readResource(uri, opts.skillDir)] } });
          } catch (e) {
            // A resource the client named wrongly is a client bug, the same as
            // an unknown tool — not a read that failed on its own terms.
            if (e instanceof ResourceError) reply({ error: { code: ERR_INVALID_PARAMS, message: e.message } });
            else reply({ error: { code: ERR_INTERNAL, message: errMessage(e) } });
          }
          return;
        }
        case "prompts/list":
          reply({ result: { prompts: prompts() } });
          return;
        case "prompts/get": {
          const name = typeof msg.params?.name === "string" ? msg.params.name : "";
          const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
          try {
            if (!adapter.getPrompt) throw new PromptError(`unknown prompt: ${name || "(none given)"}`);
            reply({ result: adapter.getPrompt(name, args) });
          } catch (e) {
            if (e instanceof PromptError) reply({ error: { code: ERR_INVALID_PARAMS, message: e.message } });
            else reply({ error: { code: ERR_INTERNAL, message: errMessage(e) } });
          }
          return;
        }
        default:
          reply({ error: { code: ERR_METHOD_NOT_FOUND, message: `method not found: ${String(msg.method)}` } });
          return;
      }
    } catch (e) {
      // Nothing above is supposed to throw. Reaching here is a bug in the
      // server, not a bad request — report it as such rather than as a tool
      // failure the model might try to work around.
      reply({ error: { code: ERR_INTERNAL, message: errMessage(e) } });
    } finally {
      if (active.get(id) === request) active.delete(id);
      lost?.removeEventListener("abort", onLost);
    }
  }

  async function handleToolCall(msg: JsonRpcMessage, reply: (out: Omit<JsonRpcMessage, "jsonrpc" | "id">) => void, context: ToolCallContext): Promise<void> {
    const params = msg.params ?? {};
    const name = typeof params.name === "string" ? params.name : "";
    const rawArgs = params.arguments ?? {};
    // A string or an array here was validated key by key — a string's
    // characters as properties — and failed with a message about the wrong thing.
    if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      reply({ error: { code: ERR_INVALID_PARAMS, message: "`arguments` must be an object" } });
      return;
    }
    const args = rawArgs as Record<string, unknown>;

    // An unknown tool and malformed arguments are PROTOCOL errors: the client
    // asked for something that doesn't exist or sent something the declared
    // schema forbids. They are not tool failures, and conflating the two hides
    // a client bug inside a model-readable result the model tries to reason
    // around.
    const decl = listTools().find((t) => t.name === name);
    if (!decl) {
      reply({ error: { code: ERR_INVALID_PARAMS, message: `unknown tool: ${name || "(none given)"}` } });
      return;
    }
    const invalid = validateArgs(decl.inputSchema, args);
    if (invalid) {
      reply({ error: { code: ERR_INVALID_PARAMS, message: invalid } });
      return;
    }

    try {
      // Some clients stringify number arguments. Validation accepts those;
      // normalize a copy so handlers observe the type their schema declares.
      const normalized = Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          decl.inputSchema.properties[key]?.type === "number" && typeof value === "string" ? Number(value) : value,
        ]),
      );
      const { text: raw, artifact, images } = await adapter.callTool(name, normalized, context);
      const text = capResponse(raw, name, maxBytes, artifact, adapter.capAdvice);
      const capped = text !== raw;
      const structured = protocol >= RICH_TOOLS_SINCE ? structuredContentFor(text, capped, decl.outputSchema !== undefined) : undefined;
      const pictures = (images ?? []).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
      reply({ result: { content: [{ type: "text", text }, ...pictures], ...(structured ? { structuredContent: structured } : {}) } });
    } catch (e) {
      // The tool ran and could not finish: a repo that won't clone, a path
      // outside the tree, a dossier that isn't there. The caller can act on all
      // of these, so they come back as a readable result, not a protocol error.
      //
      // What never lands here: a source that degraded. Those are `notes` inside
      // a successful result — an unreachable issues API is information, not a
      // failure, and reporting it as one would make the model retry work that
      // already told it everything it is going to.
      if (e instanceof InvalidParamsError) {
        reply({ error: { code: ERR_INVALID_PARAMS, message: e.message } });
        return;
      }
      if (e instanceof ToolError) {
        reply({ result: { content: [{ type: "text", text: redactUrls(e.message) }], isError: true } });
        return;
      }
      reply({ error: { code: ERR_INTERNAL, message: errMessage(e) } });
    }
  }

  return {
    handle,
    protocolVersion: () => protocol,
    setProtocolVersion: (v: ProtocolVersion) => {
      protocol = v;
    },
    tools: listTools,
  };
}

interface ActiveRequest {
  cancelled: boolean;
  answered: boolean;
  cancel(): void;
}

/**
 * A tool declaration as the negotiated revision defines it.
 *
 * `annotations` arrived in 2025-03-26, `title` and `outputSchema` in
 * 2025-06-18. Gating them was each adapter's job, so an adapter that declared
 * them unconditionally — webindex's own did — sent a 2024-11-05 client fields
 * its schema does not have. Here it holds for every adapter. `annotations.title`
 * carries the name for a 2025-03-26 client, which has no top-level `title`.
 */
function forRevision(decl: ToolDecl, protocol: ProtocolVersion): ToolDecl {
  const { title, outputSchema, annotations, ...base } = decl;
  const out: ToolDecl = { ...base };
  if (protocol >= RICH_TOOLS_SINCE) {
    if (title !== undefined) out.title = title;
    if (outputSchema !== undefined) out.outputSchema = outputSchema;
  }
  if (protocol >= ANNOTATIONS_SINCE && annotations) {
    out.annotations = title !== undefined && annotations.title === undefined ? { title, ...annotations } : annotations;
  }
  return out;
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
