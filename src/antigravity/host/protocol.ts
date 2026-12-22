import type { JSONObject } from "@ai-sdk/provider";

/** The id of a JSON-RPC request either side made. */
export type AntigravityRequestId = string | number;

/**
 * How a provider reaches Antigravity: the CLI's Agent Client Protocol server
 * (`agy acp`), relayed as JSON so a host can sit across any boundary:
 * in-process ({@link createLocalHost}), or in another process or thread over
 * a message channel (`serveAntigravityHost` / `connectAntigravityHost`). The
 * host is thin. It runs `agy acp` per agent profile, relays what it says and
 * asks, and serves the caller's tools to it over MCP; the provider does the
 * rest.
 */
export interface AntigravityHost {
	/** Whether `agy` is installed and signed in, and the models it offers. */
	status(): Promise<AntigravityStatus>;
	/**
	 * Makes an ACP request (`session/new`, `session/prompt`, …) of the server
	 * that runs `profile`'s agent, started on first use.
	 */
	request(
		profile: AntigravityAgentProfile,
		method: string,
		params: unknown,
	): Promise<unknown>;
	/** Sends an ACP notification (`session/cancel`) to `profile`'s server. */
	notify(
		profile: AntigravityAgentProfile,
		method: string,
		params: unknown,
	): Promise<void>;
	/** Answers a request a server made, by the server's key and the request's id. */
	respond(
		server: string,
		id: AntigravityRequestId,
		response: AntigravityResponse,
	): Promise<void>;
	/**
	 * Listens to what the servers send (notifications, and requests of their
	 * own, with an `id`, to {@link respond} to) and to the calls of the
	 * caller's tools ({@link TOOL_CALL_METHOD}). Returns how to stop.
	 */
	listen(handler: (message: AntigravityServerMessage) => void): () => void;
	/**
	 * Serves tools over MCP under `id`, returning the server to give a
	 * session. Served again under an id, they replace what it had.
	 */
	serveTools(
		id: string,
		tools: AntigravityToolDefinition[],
	): Promise<AntigravityMcpServer>;
	/** Stops serving the tools under `id`; calls still waiting are refused. */
	unserveTools(id: string): Promise<void>;
	/** Answers a call of the caller's tools, by the id its event gave. */
	answerTool(callId: string, answer: AntigravityToolAnswer): Promise<void>;
}

/**
 * Which agent a server runs: `agy acp` takes one per process, and a session
 * keeps the agent it was made with.
 */
export interface AntigravityAgentProfile {
	/**
	 * `antigravity` for its own system prompt and default components, which
	 * the call's instructions are appended to. Without it, the agent is
	 * barebones and the call's instructions are its whole system prompt.
	 */
	preset?: "antigravity";
	/**
	 * Built-in tools by name (`read_file`, `run_command`, …), or `antigravity`
	 * for its default set. None by default.
	 */
	tools?: string[] | "antigravity";
}

/** The name the caller's tools are served under: `mcp_tools_<name>`. */
export const TOOLS_SERVER = "tools";

/** Antigravity's default tools, for a barebones agent that wants them all. */
export const DEFAULT_TOOLS = [
	"read_file",
	"edit_file",
	"write_file",
	"run_command",
	"manage_task",
	"search_web",
	"ask_question",
	"invoke_subagent",
	"define_subagent",
	"manage_subagents",
	"send_message",
	"schedule",
	"update_steps",
	"run_workflow",
];

/** The key of the server that runs a profile's agent. */
export const profileKey = (profile: AntigravityAgentProfile): string =>
	JSON.stringify({
		preset: profile.preset ?? null,
		tools: Array.isArray(profile.tools)
			? [...new Set(profile.tools)].sort()
			: (profile.tools ?? []),
	});

export type AntigravityResponse =
	{ result: unknown } | { error: { code: number; message: string } };

/** A notification or request from a server, or a call of the caller's tools. */
export interface AntigravityServerMessage {
	/** The key of the server it came from ({@link profileKey}). */
	server: string;
	method: string;
	params: any;
	/** Set on requests, which wait on an answer. */
	id?: AntigravityRequestId;
}

/**
 * What the host sends when one of the caller's tools is called:
 * {@link AntigravityToolCall} as its params.
 */
export const TOOL_CALL_METHOD = "host/toolCall";
/**
 * What the host sends when a call of the caller's tools is dropped before it
 * was answered (Antigravity cancelled it or timed out): `{ callId }`.
 */
export const TOOL_CALL_CLOSED_METHOD = "host/toolCallClosed";
/** What the host sends when a server stops: its sessions are gone. */
export const CLOSED_METHOD = "host/closed";

export interface AntigravityToolCall {
	/** What to answer it by. */
	callId: string;
	/** The id the tools were served under. */
	toolsId: string;
	/** The ACP session that called it. */
	sessionId?: string;
	name: string;
	input: unknown;
}

/** A tool of the provider's caller, which the host serves over MCP. */
export interface AntigravityToolDefinition {
	name: string;
	description?: string;
	inputSchema: JSONObject;
}

/** The content of a tool result, as MCP has it. */
export type AntigravityToolContent =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string };

export interface AntigravityToolAnswer {
	content: AntigravityToolContent[];
	isError?: boolean;
}

/** An MCP server, as an ACP session takes it. */
export type AntigravityMcpServer =
	| {
			type: "http";
			name: string;
			url: string;
			headers: { name: string; value: string }[];
	  }
	| {
			name: string;
			command: string;
			args: string[];
			env: { name: string; value: string }[];
	  };

/** One of the models the account is offered. */
export interface AntigravityModelInfo {
	/** What to pass as the model: a family (`gemini-helium`) with its effort. */
	id: string;
	name?: string;
}

export interface AntigravityStatus {
	installed: boolean;
	loggedIn: boolean;
	version?: string;
	error?: string;
	/** What the signed-in account is offered, once it has been asked. */
	models?: AntigravityModelInfo[];
}
