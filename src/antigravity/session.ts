import type {
	JSONObject,
	JSONValue,
	LanguageModelV4FinishReason,
	LanguageModelV4StreamPart,
	LanguageModelV4Usage,
	SharedV4ProviderMetadata,
	SharedV4Warning,
} from "@ai-sdk/provider";
import {
	type AntigravityAgentProfile,
	type AntigravityHost,
	type AntigravityMcpServer,
	type AntigravityRequestId,
	type AntigravityServerMessage,
	type AntigravityToolAnswer,
	type AntigravityToolCall,
	type AntigravityToolDefinition,
	CLOSED_METHOD,
	profileKey,
	TOOL_CALL_CLOSED_METHOD,
	TOOL_CALL_METHOD,
	TOOLS_SERVER,
} from "./host/protocol.ts";
import {
	type AntigravityContentBlock,
	lateResults,
	METADATA_KEY,
	type Tail,
	toToolAnswer,
} from "./prompt.ts";

/**
 * How long a call of the caller's tools is waited on before its turn is
 * cancelled: Antigravity gives up on an MCP call after three minutes, and
 * would tell the model it failed. Its result goes in the next message then.
 */
export const DEADLINE_MS = 165_000;

/** The prefix of the calls of the caller's tools, as Antigravity names them. */
const CLIENT_PREFIX = `mcp_${TOOLS_SERVER}_`;

/** A step's end, as {@link LanguageModelV4StreamPart} metadata says what it waits on. */
export type AntigravityAwaiting =
	/** The caller's tools to answer. */
	| "tools"
	/** The caller to approve or deny Antigravity's own tools. */
	| "approval"
	/** Nothing: the turn goes on, to be streamed by the next call. */
	| "continue";

/** A stream's `error`, from Antigravity. */
export class AntigravityError extends Error {
	override name = "AntigravityError";
}

/** How a step's call found its session. */
export type Route = "continue" | "fork" | "redo" | "new";

/** What a session is given, but each turn can change. */
interface SessionConfig {
	/** The call's instructions, appended to the agent's (empty, barebones). */
	system?: string;
	cwd: string;
	additionalDirectories?: string[];
	/** MCP servers beyond the call's tools. */
	mcpServers: AntigravityMcpServer[];
}

/** What a step needs of the call it streams for. */
export interface StepContext {
	profile: AntigravityAgentProfile;
	/** Antigravity's names of the built-ins the call declared, to their keys. */
	declared: Map<string, string>;
	tools: AntigravityToolDefinition[];
	config: SessionConfig;
	/** The model family and thinking level to run, if not the account's. */
	model: { family?: string; effort?: string };
	mode?: string;
	includeRawChunks: boolean;
	warnings: SharedV4Warning[];
	abortSignal?: AbortSignal;
	toBlocks: (messages: Tail["messages"]) => Promise<AntigravityContentBlock[]>;
	route?: Route;
}

/** Token counts, as Antigravity reports a turn's so far. */
interface TurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	cachedWriteTokens: number;
	thoughtTokens: number;
	totalTokens?: number;
}

const ZERO: TurnUsage = {
	inputTokens: 0,
	outputTokens: 0,
	cachedReadTokens: 0,
	cachedWriteTokens: 0,
	thoughtTokens: 0,
};

const KEYS = [
	"inputTokens",
	"outputTokens",
	"cachedReadTokens",
	"cachedWriteTokens",
	"thoughtTokens",
] as const;

const add = (a: TurnUsage, b: TurnUsage, sign = 1): TurnUsage =>
	Object.fromEntries(
		KEYS.map((key) => [key, (a[key] ?? 0) + sign * (b[key] ?? 0)]),
	) as unknown as TurnUsage;

const usageOf = (usage: TurnUsage | undefined): LanguageModelV4Usage => {
	if (!usage)
		return {
			inputTokens: {
				total: undefined,
				noCache: undefined,
				cacheRead: undefined,
				cacheWrite: undefined,
			},
			outputTokens: { total: undefined, text: undefined, reasoning: undefined },
		};
	return {
		inputTokens: {
			total: usage.inputTokens,
			noCache: usage.inputTokens - usage.cachedReadTokens,
			cacheRead: usage.cachedReadTokens,
			cacheWrite: usage.cachedWriteTokens,
		},
		outputTokens: {
			total: usage.outputTokens,
			text: usage.outputTokens - usage.thoughtTokens,
			reasoning: usage.thoughtTokens,
		},
		raw: usage as unknown as JSONObject,
	};
};

const json = (value: unknown): JSONValue =>
	value === undefined ? null : JSON.parse(JSON.stringify(value));

interface Call {
	/** Antigravity's id of the call: the AI SDK's too. */
	id: string;
	/** What Antigravity calls the tool. */
	name: string;
	/** What the call's caller calls it. */
	toolName: string;
	kind: "client" | "builtin";
	/** Declared by no call: a dynamic tool. */
	dynamic: boolean;
	input: unknown;
	/** The host's id of a client call, to answer it by. */
	mcp?: string;
	/** A permission request waiting on the caller. */
	permission?: { id: AntigravityRequestId; options: PermissionOption[] };
	/** The step it was streamed in. */
	announced?: number;
	/**
	 * `starting` until a client call reaches the host; `open` while
	 * Antigravity runs it; `waiting` on the caller; `lapsed` when its turn
	 * was cancelled waiting; `done` once answered or its result was streamed.
	 */
	state: "starting" | "open" | "waiting" | "lapsed" | "done";
}

interface PermissionOption {
	optionId: string;
	kind: string;
}

type Event =
	| { type: "update"; update: any }
	| { type: "tool"; call: AntigravityToolCall }
	| { type: "tool-closed"; callId: string }
	| { type: "permission"; id: AntigravityRequestId; params: any }
	| {
			type: "end";
			stopReason?: string;
			usage?: TurnUsage;
			error?: string;
	  }
	| { type: "closed"; message: string };

/** A step's own state. */
interface Step {
	/** Tool calls the step streamed. */
	calls: number;
	/** The step's model call is done. */
	generated: boolean;
	usage?: TurnUsage;
	/** The text or reasoning block streaming. */
	block?: { id: string; kind: "text" | "reasoning" };
	awaiting?: AntigravityAwaiting;
	/** How the turn ended, if it did. */
	stopReason?: string;
	aborted: boolean;
	done: boolean;
}

type Hooks = {
	register: (session: Session) => void;
	unregister: (session: Session) => void;
	ttlMs: number;
};

/** The sessions a provider has open, by session id, and the host's messages to them. */
export class SessionRegistry {
	private sessions = new Map<string, Session>();
	private hosts = new WeakSet<AntigravityHost>();

	get = (id: string) => this.sessions.get(id);
	register = (session: Session) =>
		this.sessions.set(session.sessionId, session);
	unregister = (session: Session) => {
		if (this.sessions.get(session.sessionId) === session)
			this.sessions.delete(session.sessionId);
	};
	all = () => [...this.sessions.values()];

	/** Routes what `host` sends to the sessions it is about. */
	attach(host: AntigravityHost) {
		if (this.hosts.has(host)) return;
		this.hosts.add(host);
		host.listen((message) => this.route(host, message));
	}

	private route(host: AntigravityHost, message: AntigravityServerMessage) {
		const { method, params } = message;
		switch (method) {
			case "session/update":
				this.sessions
					.get(params?.sessionId)
					?.push({ type: "update", update: params.update });
				return;
			case TOOL_CALL_METHOD: {
				const call = params as AntigravityToolCall;
				const session = this.all().find((s) => s.servesTools(call.toolsId));
				if (session) session.push({ type: "tool", call });
				else
					void host
						.answerTool(call.callId, {
							content: [{ type: "text", text: "No session takes this call." }],
							isError: true,
						})
						.catch(() => {});
				return;
			}
			case TOOL_CALL_CLOSED_METHOD:
				for (const session of this.all())
					session.push({ type: "tool-closed", callId: params.callId });
				return;
			case CLOSED_METHOD:
				for (const session of this.all())
					if (session.server === message.server)
						session.push({ type: "closed", message: params?.message });
				return;
		}
		if (message.id === undefined) return;
		const session =
			typeof params?.sessionId === "string"
				? this.sessions.get(params.sessionId)
				: undefined;
		if (method === "session/request_permission" && session) {
			session.push({ type: "permission", id: message.id, params });
			return;
		}
		void host
			.respond(
				message.server,
				message.id,
				method === "session/request_permission"
					? { result: { outcome: { outcome: "cancelled" } } }
					: { error: { code: -32601, message: `Not supported: ${method}` } },
			)
			.catch(() => {});
	}
}

/** What ACP calls a session's MCP servers and other settings. */
const sessionParams = (
	config: SessionConfig,
	tools: AntigravityMcpServer | undefined,
) => ({
	cwd: config.cwd,
	...(config.additionalDirectories?.length && {
		additionalDirectories: config.additionalDirectories,
	}),
	mcpServers: [...(tools ? [tools] : []), ...config.mcpServers],
	_meta: {
		antigravity: {
			...(config.system && { systemPrompt: { append: config.system } }),
			...(tools && { eagerMcpServers: [TOOLS_SERVER] }),
		},
	},
});

const keyOf = (ctx: StepContext) =>
	JSON.stringify({ config: ctx.config, tools: ctx.tools });

/** The current values of a session's config options, as ACP reports them. */
const optionsOf = (result: any): Record<string, string> =>
	Object.fromEntries(
		((result?.configOptions ?? []) as any[])
			.filter((option) => typeof option?.currentValue === "string")
			.map((option) => [option.id, option.currentValue]),
	);

/**
 * One Antigravity session (conversation), open in a host: its turns streamed
 * a step at a time, and waiting between steps for what the next call brings.
 * What happens while no step streams is kept for the next.
 */
export class Session {
	readonly sessionId: string;
	readonly profile: AntigravityAgentProfile;
	/** The key of the server it is open in. */
	readonly server: string;
	/** Where the conversation is: `<turn>#<step>`. */
	cursor?: string;
	ended = false;
	attached = false;

	private running = false;
	private idle?: () => void;
	private turn = 0;
	private step = 0;
	private blocks = 0;
	/** The last message id streamed, and the one the current turn began after. */
	private messageId?: string;
	private base?: string;
	/** The turn's usage so far, as last reported. */
	private turnUsage?: TurnUsage;
	private events: Event[] = [];
	private wake?: () => void;
	private calls = new Map<string, Call>();
	/** Client calls Antigravity started that haven't reached the host. */
	private unmatched: Call[] = [];
	/** Client calls by the host's id. */
	private byMcp = new Map<string, Call>();
	/** What the user said while a turn ran, for the next. */
	private queued: AntigravityContentBlock[][] = [];
	private options: Record<string, string>;
	private toolsId: string;
	private key: string;
	/** Settings that changed while a turn ran, for the next. */
	private stale = false;
	private error?: string;
	private deadline?: ReturnType<typeof setTimeout>;
	private timer?: ReturnType<typeof setTimeout>;
	private ctx: StepContext;

	private readonly host: AntigravityHost;
	private readonly hooks: Hooks;

	private constructor(
		host: AntigravityHost,
		sessionId: string,
		ctx: StepContext,
		toolsId: string,
		result: unknown,
		hooks: Hooks,
	) {
		this.host = host;
		this.hooks = hooks;
		this.sessionId = sessionId;
		this.profile = ctx.profile;
		this.server = profileKey(ctx.profile);
		this.ctx = ctx;
		this.toolsId = toolsId;
		this.key = keyOf(ctx);
		this.options = optionsOf(result);
		hooks.register(this);
	}

	/**
	 * Opens a session in `host`: a new one, or a fork of a saved one after
	 * the turn with message `messageId`.
	 */
	static async open(
		host: AntigravityHost,
		ctx: StepContext,
		hooks: Hooks,
		from?: { sessionId: string; messageId: string },
	) {
		const toolsId = crypto.randomUUID();
		const tools = ctx.tools.length
			? await host.serveTools(toolsId, ctx.tools)
			: undefined;
		const params = sessionParams(ctx.config, tools);
		let result: any;
		try {
			result = from
				? await host.request(ctx.profile, "session/fork", {
						...params,
						sessionId: from.sessionId,
						_meta: {
							...params._meta,
							jetbrains: { air: { fork: { messageId: from.messageId } } },
						},
					})
				: await host.request(ctx.profile, "session/new", params);
		} catch (error) {
			await host.unserveTools(toolsId).catch(() => {});
			throw error;
		}
		const session = new Session(
			host,
			result.sessionId,
			ctx,
			toolsId,
			result,
			hooks,
		);
		if (from) session.messageId = from.messageId;
		await session.configure();
		return session;
	}

	/** Whether the tools served under `id` are this session's. */
	servesTools(id: string) {
		return !this.ended && this.toolsId === id;
	}

	/** Whether a call that left the conversation at `cursor` continues here. */
	canContinue(cursor: string, ctx: StepContext) {
		return (
			!this.ended &&
			!this.attached &&
			this.cursor === cursor &&
			this.server === profileKey(ctx.profile)
		);
	}

	/** Brings what a call changed into the session, between its turns. */
	async update(ctx: StepContext) {
		this.ctx = ctx;
		if (keyOf(ctx) !== this.key) {
			if (this.running) {
				this.stale = true;
				ctx.warnings.push({
					type: "other",
					message:
						"Antigravity takes changed instructions, tools or MCP servers from its next turn on.",
				});
			} else await this.reopen();
		}
		if (!this.running) await this.configure();
	}

	/** Resumes the session in place with the call's tools and settings. */
	private async reopen() {
		const ctx = this.ctx;
		const old = this.toolsId;
		this.toolsId = crypto.randomUUID();
		const tools = ctx.tools.length
			? await this.host.serveTools(this.toolsId, ctx.tools)
			: undefined;
		const result = await this.host.request(this.profile, "session/resume", {
			...sessionParams(ctx.config, tools),
			sessionId: this.sessionId,
		});
		this.options = { ...this.options, ...optionsOf(result) };
		this.key = keyOf(ctx);
		this.stale = false;
		await this.host.unserveTools(old).catch(() => {});
	}

	/** Sets the model, thinking level and mode a call asks for. */
	private async configure() {
		const { model, mode } = this.ctx;
		const set = async (configId: string, value: string | undefined) => {
			if (!value || this.options[configId] === value) return;
			try {
				const result = await this.host.request(
					this.profile,
					"session/set_config_option",
					{ sessionId: this.sessionId, configId, value },
				);
				this.options = { ...this.options, ...optionsOf(result) };
				this.options[configId] = value;
			} catch (error) {
				this.ctx.warnings.push({
					type: "other",
					message: `Antigravity didn't take ${configId} ${value}: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		};
		await set("model", model.family);
		await set("thought_level", model.effort);
		await set("mode", mode);
	}

	/** Starts a turn with `prompt`. */
	private async start(prompt: AntigravityContentBlock[]) {
		if (this.stale) await this.reopen();
		await this.configure();
		this.running = true;
		this.turn++;
		this.base = this.messageId;
		this.turnUsage = undefined;
		this.cursor = `${this.turn}#${this.step}`;
		this.host
			.request(this.profile, "session/prompt", {
				sessionId: this.sessionId,
				prompt: prompt.length ? prompt : [{ type: "text", text: "Continue." }],
			})
			.then(
				(result: any) =>
					this.push({
						type: "end",
						stopReason: result?.stopReason,
						usage: result?.usage,
					}),
				(error) =>
					this.push({
						type: "end",
						error: error instanceof Error ? error.message : String(error),
					}),
			);
	}

	/** Sends the session its first prompt. */
	async begin(prompt: AntigravityContentBlock[]) {
		await this.start(prompt);
	}

	/**
	 * Gives the session what came after its cursor: results for the
	 * caller's calls it waits on, answers to what it asked, then what the
	 * user said. What the call left unanswered is refused.
	 */
	async deliver(tail: Tail) {
		const lapsed = [...this.calls.values()].filter(
			(call) => call.state === "lapsed",
		);
		if (lapsed.length) {
			// The turn was cancelled while it waited: what it waited on goes in
			// the next message, once the cancelled turn has ended.
			if (this.running)
				await new Promise<void>((resolve) => {
					this.idle = resolve;
				});
			this.events = [];
			const late = lapsed.map((call) => {
				call.state = "done";
				const result = tail.results.find((r) => r.toolCallId === call.id);
				return {
					toolName: call.toolName,
					output: result?.output ?? {
						type: "error-text" as const,
						value: "No result was given.",
					},
				};
			});
			const blocks = await this.ctx.toBlocks(tail.messages);
			return this.start([{ type: "text", text: lateResults(late) }, ...blocks]);
		}

		for (const result of tail.results) {
			const call = this.calls.get(result.toolCallId);
			if (call?.kind === "client" && call.state === "waiting")
				await this.answer(call, toToolAnswer(result.output));
		}
		for (const approval of tail.approvals) {
			const call = this.calls.get(approval.approvalId);
			if (call?.permission) await this.decide(call, approval.approved);
		}
		for (const call of this.calls.values()) {
			if (call.state === "waiting" && call.kind === "client")
				await this.answer(call, {
					content: [{ type: "text", text: "No result was given." }],
					isError: true,
				});
			if (call.permission) await this.decide(call, false);
		}
		const blocks = await this.ctx.toBlocks(tail.messages);
		if (!blocks.length) return;
		if (!this.running) return this.start(blocks);
		this.queued.push(blocks);
	}

	private async answer(call: Call, answer: AntigravityToolAnswer) {
		call.state = "done";
		if (call.mcp) await this.host.answerTool(call.mcp, answer);
		this.settleDeadline();
	}

	/** Answers a permission request with the option of the kind wanted. */
	private async decide(call: Call, allow: boolean) {
		const permission = call.permission;
		if (!permission) return;
		call.permission = undefined;
		call.state = allow ? "open" : "done";
		const option = permission.options.find((o) =>
			o.kind.startsWith(allow ? "allow" : "reject"),
		);
		await this.host.respond(
			this.server,
			permission.id,
			option
				? {
						result: {
							outcome: { outcome: "selected", optionId: option.optionId },
						},
					}
				: { result: { outcome: { outcome: "cancelled" } } },
		);
	}

	/** Cancels the turn before Antigravity gives up on a call still waiting. */
	private settleDeadline() {
		const waiting = [...this.calls.values()].some(
			(call) => call.state === "waiting",
		);
		if (!waiting) {
			clearTimeout(this.deadline);
			this.deadline = undefined;
			return;
		}
		if (this.deadline) return;
		this.deadline = setTimeout(() => {
			this.deadline = undefined;
			let lapsed = false;
			for (const call of this.calls.values())
				if (call.state === "waiting") {
					call.state = "lapsed";
					lapsed = true;
				}
			if (lapsed && this.running)
				void this.host
					.notify(this.profile, "session/cancel", {
						sessionId: this.sessionId,
					})
					.catch(() => {});
		}, DEADLINE_MS);
		(this.deadline as { unref?: () => void }).unref?.();
	}

	/** Takes an event from the host. */
	push(event: Event) {
		if (event.type === "tool-closed") {
			const call = this.byMcp.get(event.callId);
			if (call?.state === "waiting") call.state = "done";
			return;
		}
		if (event.type === "end") {
			this.running = false;
			this.idle?.();
			this.idle = undefined;
		}
		if (event.type === "closed") {
			this.ended = true;
			this.running = false;
			this.idle?.();
			this.hooks.unregister(this);
		}
		this.events.push(event);
		this.wake?.();
	}

	private next(signal?: AbortSignal) {
		return new Promise<Event | "abort">((resolve) => {
			if (signal?.aborted) return resolve("abort");
			const event = this.events.shift();
			if (event) return resolve(event);
			const done = (value: Event | "abort") => {
				signal?.removeEventListener("abort", onAbort);
				this.wake = undefined;
				resolve(value);
			};
			const onAbort = () => done("abort");
			signal?.addEventListener("abort", onAbort, { once: true });
			this.wake = () => {
				const event = this.events.shift();
				if (event) done(event);
			};
		});
	}

	/** Closes the session; it can still be forked from where it was saved. */
	async close() {
		clearTimeout(this.timer);
		clearTimeout(this.deadline);
		if (this.ended) return;
		this.ended = true;
		this.hooks.unregister(this);
		await this.host.unserveTools(this.toolsId).catch(() => {});
		await this.host
			.request(this.profile, "session/close", { sessionId: this.sessionId })
			.catch(() => {});
	}

	private metadata(extra?: Record<string, unknown>): SharedV4ProviderMetadata {
		const profile = this.server === profileKey({}) ? undefined : this.server;
		return {
			[METADATA_KEY]: {
				sessionId: this.sessionId,
				...(this.cursor && { cursor: this.cursor }),
				...(this.messageId && { messageId: this.messageId }),
				...(this.base && { base: this.base }),
				...(profile && { profile }),
				...((extra ?? {}) as JSONObject),
			},
		};
	}

	/** Streams one step: what is buffered, then on until the step ends. */
	async *stream(ctx: StepContext): AsyncGenerator<LanguageModelV4StreamPart> {
		this.ctx = ctx;
		this.attached = true;
		clearTimeout(this.timer);
		this.step++;
		this.cursor = `${this.turn}#${this.step}`;
		const step: Step = {
			calls: 0,
			generated: false,
			aborted: false,
			done: false,
		};
		yield { type: "stream-start", warnings: ctx.warnings };
		yield {
			type: "response-metadata",
			id: this.sessionId,
			modelId: this.options.model ?? ctx.model.family,
			timestamp: new Date(),
		};
		try {
			while (!this.ended && !step.done) {
				if (!this.running && !this.events.length) break;
				const event = await this.next(ctx.abortSignal);
				if (event === "abort") {
					step.aborted = true;
					break;
				}
				yield* this.handle(event, step);
			}
			yield* this.finish(step);
		} finally {
			this.attached = false;
			if (!this.ended) {
				this.timer = setTimeout(() => void this.close(), this.hooks.ttlMs);
				(this.timer as { unref?: () => void }).unref?.();
			}
		}
	}

	private *endBlock(
		step: Step,
		extra?: Record<string, unknown>,
	): Generator<LanguageModelV4StreamPart> {
		if (!step.block) return;
		const { id, kind } = step.block;
		step.block = undefined;
		yield { type: `${kind}-end`, id, providerMetadata: this.metadata(extra) };
	}

	private *delta(
		step: Step,
		kind: "text" | "reasoning",
		text: string,
	): Generator<LanguageModelV4StreamPart> {
		if (!text) return;
		if (step.block?.kind !== kind) {
			yield* this.endBlock(step);
			step.block = { id: `${this.sessionId}:${this.blocks++}`, kind };
			yield { type: `${kind}-start`, id: step.block.id };
		}
		yield { type: `${kind}-delta`, id: step.block.id, delta: text };
	}

	/** Whether an event starts a model call after the step's, which ends it. */
	private nextCall(event: Event, step: Step) {
		if (!step.generated || !step.calls) return false;
		step.awaiting = "continue";
		step.done = true;
		this.events.unshift(event);
		return true;
	}

	private register(update: any): Call {
		const existing = this.calls.get(update.toolCallId);
		if (existing) return existing;
		const name = String(update.name ?? update.title ?? "tool");
		const client = name.startsWith(CLIENT_PREFIX);
		const input = update.rawInput ?? update.args ?? {};
		const call: Call = {
			id: update.toolCallId,
			name,
			toolName: client
				? name.slice(CLIENT_PREFIX.length)
				: (this.ctx.declared.get(name) ?? name),
			kind: client ? "client" : "builtin",
			dynamic: !client && !this.ctx.declared.has(name),
			input,
			state: client ? "starting" : "open",
		};
		this.calls.set(call.id, call);
		if (client) this.unmatched.push(call);
		return call;
	}

	private callPart(call: Call): LanguageModelV4StreamPart {
		call.announced = this.step;
		return {
			type: "tool-call",
			toolCallId: call.id,
			toolName: call.toolName,
			input: JSON.stringify(call.input ?? {}),
			...(call.kind === "builtin" && { providerExecuted: true }),
			...(call.dynamic && { dynamic: true }),
			providerMetadata: this.metadata(),
		};
	}

	private async *handle(
		event: Event,
		step: Step,
	): AsyncGenerator<LanguageModelV4StreamPart> {
		switch (event.type) {
			case "update":
				if (this.ctx.includeRawChunks)
					yield { type: "raw", rawValue: event.update };
				yield* this.read(event, step);
				return;
			case "tool": {
				const call =
					this.unmatched.shift() ??
					this.register({
						toolCallId: event.call.callId,
						name: `${CLIENT_PREFIX}${event.call.name}`,
					});
				this.unmatched = this.unmatched.filter((c) => c !== call);
				call.toolName = event.call.name;
				call.input = event.call.input;
				call.mcp = event.call.callId;
				call.state = "waiting";
				this.byMcp.set(call.mcp, call);
				yield* this.endBlock(step);
				yield this.callPart(call);
				step.calls++;
				// Antigravity runs a batch's calls one after another: the next
				// comes once this one is answered, in the next step.
				step.awaiting = "tools";
				step.done = true;
				this.settleDeadline();
				return;
			}
			case "permission": {
				const call = this.register(event.params.toolCall ?? {});
				const options: PermissionOption[] = event.params.options ?? [];
				if (call.kind === "client") {
					const allow = options.find((o) => o.kind?.startsWith("allow"));
					await this.host.respond(
						this.server,
						event.id,
						allow
							? {
									result: {
										outcome: { outcome: "selected", optionId: allow.optionId },
									},
								}
							: { result: { outcome: { outcome: "cancelled" } } },
					);
					return;
				}
				call.permission = { id: event.id, options };
				call.input = event.params.toolCall?.rawInput ?? call.input;
				yield* this.endBlock(step);
				// Approvals go with their calls: one asked about after its step
				// is streamed again.
				if (call.announced !== this.step) {
					yield this.callPart(call);
					step.calls++;
				}
				yield {
					type: "tool-approval-request",
					approvalId: call.id,
					toolCallId: call.id,
					providerMetadata: this.metadata({
						...(event.params.toolCall?.title && {
							title: event.params.toolCall.title,
						}),
						...(event.params.toolCall?._meta?.antigravity?.autoReview && {
							autoReview: json(
								event.params.toolCall._meta.antigravity.autoReview,
							),
						}),
					}),
				};
				step.awaiting = "approval";
				step.done = true;
				return;
			}
			case "end": {
				if (event.error) this.error = event.error;
				const queued = this.queued.splice(0);
				if (queued.length && !step.aborted && !this.ended && !event.error) {
					// What the user said meanwhile starts the next turn, in this step.
					yield* this.endBlock(step);
					await this.start(queued.flat());
					return;
				}
				step.stopReason =
					event.stopReason ?? (event.error ? "error" : undefined);
				step.done = true;
				return;
			}
			case "closed":
				this.error = event.message ?? "Antigravity stopped.";
				step.done = true;
				return;
		}
	}

	private *read(
		event: Extract<Event, { type: "update" }>,
		step: Step,
	): Generator<LanguageModelV4StreamPart> {
		const update = event.update ?? {};
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (this.nextCall(event, step)) return;
				if (typeof update.messageId === "string")
					this.messageId = update.messageId;
				const text = update.content?.type === "text" ? update.content.text : "";
				yield* this.delta(
					step,
					update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning",
					text,
				);
				return;
			}
			case "usage_update": {
				const usage: TurnUsage | undefined =
					update._meta?.antigravity?.turnUsage;
				if (!usage) return;
				if (this.nextCall(event, step)) return;
				// What the turn used so far: this model call's is what's new.
				step.usage = add(
					step.usage ?? ZERO,
					add(usage, this.turnUsage ?? ZERO, -1),
				);
				this.turnUsage = usage;
				step.generated = true;
				return;
			}
			case "tool_call": {
				const call = this.register(update);
				if (call.kind === "client" || call.announced !== undefined) return;
				yield* this.endBlock(step);
				yield this.callPart(call);
				step.calls++;
				return;
			}
			case "tool_call_update": {
				if (update.status !== "completed" && update.status !== "failed") return;
				const call = this.calls.get(update.toolCallId) ?? this.register(update);
				if (call.kind === "client") {
					if (call.state === "starting") call.state = "done";
					return;
				}
				if (call.state === "done") return;
				call.state = "done";
				if (call.announced === undefined) {
					yield* this.endBlock(step);
					yield this.callPart(call);
					step.calls++;
				}
				const text = (update.content ?? [])
					.map((item: any) =>
						item?.content?.type === "text" ? item.content.text : "",
					)
					.filter(Boolean)
					.join("\n");
				yield {
					type: "tool-result",
					toolCallId: call.id,
					toolName: call.toolName,
					result: json(update.rawOutput ?? text) as NonNullable<JSONValue>,
					...(update.status === "failed" && { isError: true }),
					...(call.dynamic && { dynamic: true }),
					providerMetadata: this.metadata(),
				};
				return;
			}
		}
	}

	private async *finish(step: Step): AsyncGenerator<LanguageModelV4StreamPart> {
		if (step.aborted) {
			this.queued = [];
			for (const call of this.calls.values()) {
				if (call.state === "waiting" && call.mcp)
					await this.host
						.answerTool(call.mcp, {
							content: [{ type: "text", text: "Interrupted." }],
							isError: true,
						})
						.catch(() => {});
				if (call.state !== "done") call.state = "done";
				call.permission = undefined;
			}
			this.settleDeadline();
			if (this.running)
				await this.host
					.notify(this.profile, "session/cancel", { sessionId: this.sessionId })
					.catch(() => {});
		}

		const stop = step.stopReason;
		const turnEnd = !!stop && stop !== "error";
		yield* this.endBlock(step, turnEnd ? { turnEnd } : undefined);

		const awaiting: AntigravityAwaiting[] = step.awaiting
			? [step.awaiting]
			: [];
		let unified: LanguageModelV4FinishReason["unified"];
		let error = this.error;
		if (step.aborted) unified = "other";
		else if (error) unified = "error";
		else if (step.awaiting) unified = "tool-calls";
		else if (stop)
			unified =
				stop === "end_turn"
					? "stop"
					: stop === "max_tokens"
						? "length"
						: stop === "refusal"
							? "content-filter"
							: "other";
		else if (this.ended) {
			unified = "error";
			error = "Antigravity ended unexpectedly.";
		} else unified = "stop";
		if (error) {
			this.error = undefined;
			yield { type: "error", error: new AntigravityError(error) };
		}

		const extra = {
			awaiting,
			...(turnEnd && { turnEnd }),
		};
		yield {
			type: "custom",
			kind: "antigravity.step",
			providerMetadata: this.metadata(extra),
		};
		yield {
			type: "finish",
			finishReason: { unified, raw: stop },
			// A step without a model call of its own (the next call of a batch) used none.
			usage: usageOf(step.usage ?? (step.aborted ? undefined : ZERO)),
			providerMetadata: this.metadata({
				...extra,
				...(this.ctx.route && { route: this.ctx.route }),
				...(this.options.model && { model: this.options.model }),
				...(this.options.thought_level && {
					effort: this.options.thought_level,
				}),
			}),
		};
	}
}
