import type {
	JSONObject,
	LanguageModelV4,
	LanguageModelV4CallOptions,
	LanguageModelV4Content,
	LanguageModelV4StreamPart,
	SharedV4Warning,
} from "@ai-sdk/provider";
import {
	convertAsyncIteratorToReadableStream,
	createNullLanguageModelUsage,
	parseProviderOptions,
} from "@ai-sdk/provider-utils";
import {
	type AntigravityAgentProfile,
	type AntigravityHost,
	type AntigravityMcpServer,
	type AntigravityToolDefinition,
	profileKey,
} from "./host/protocol.ts";
import {
	type AntigravityModelId,
	AntigravityOptions,
	type AntigravityProviderSettings,
} from "./options.ts";
import {
	defaultTranscript,
	findCursor,
	getSystem,
	getTail,
	METADATA_KEY,
	toBlocks,
	turnStart,
} from "./prompt.ts";
import {
	type Route,
	Session,
	type SessionRegistry,
	type StepContext,
} from "./session.ts";
import { TOOL_ID_PREFIX } from "./tools.ts";

const PROVIDER = "antigravity";

type Reasoning = NonNullable<LanguageModelV4CallOptions["reasoning"]>;

/** Antigravity's thinking levels. */
const LEVELS = ["low", "medium", "high", "xhigh"];

/** A call's `reasoning`, as the thinking level that comes closest. */
const levels: Record<Exclude<Reasoning, "provider-default">, string> = {
	none: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
};

const unsupportedSettings = [
	"maxOutputTokens",
	"temperature",
	"topP",
	"topK",
	"stopSequences",
	"presencePenalty",
	"frequencyPenalty",
	"seed",
] as const satisfies (keyof LanguageModelV4CallOptions)[];

/** A model id as its family and thinking level: `gemini-helium-high`. */
export function parseModelId(modelId: string): {
	family?: string;
	effort?: string;
} {
	if (!modelId || modelId === "default") return {};
	const match = /^(.+)-(low|medium|high|xhigh)$/.exec(modelId);
	return match ? { family: match[1], effort: match[2] } : { family: modelId };
}

/** The thinking level a call asks for, if any. */
function effortOf(
	parsed: string | undefined,
	reasoning: LanguageModelV4CallOptions["reasoning"],
	effort: string | undefined,
	warnings: SharedV4Warning[],
) {
	if (effort) return effort;
	if (!reasoning || reasoning === "provider-default") return parsed;
	if (reasoning === "none")
		warnings.push({
			type: "unsupported",
			feature: "reasoning: none",
			details: "Antigravity always thinks; its lowest level is used",
		});
	return levels[reasoning];
}

const toMcpServer = (
	name: string,
	server: NonNullable<AntigravityOptions["mcpServers"]>[string],
): AntigravityMcpServer =>
	"url" in server
		? {
				type: "http",
				name,
				url: server.url,
				headers: Object.entries(server.headers ?? {}).map(([key, value]) => ({
					name: key,
					value,
				})),
			}
		: {
				name,
				command: server.command,
				args: server.args ?? [],
				env: Object.entries(server.env ?? {}).map(([key, value]) => ({
					name: key,
					value,
				})),
			};

/** What a call to the model sets up, from its options. */
async function prepare(
	modelId: string,
	options: LanguageModelV4CallOptions,
	settings: AntigravityProviderSettings,
	modelDefaults: AntigravityOptions | undefined,
) {
	const warnings: SharedV4Warning[] = [];
	const own = await parseProviderOptions({
		provider: METADATA_KEY,
		providerOptions: options.providerOptions,
		schema: AntigravityOptions,
	});
	const opts: AntigravityOptions = {
		...settings.defaults,
		...modelDefaults,
		...own,
	};

	for (const setting of unsupportedSettings)
		if (options[setting] !== undefined)
			warnings.push({ type: "unsupported", feature: setting });

	// The call's tools: its own, served over MCP, and Antigravity's it declared.
	const declared = new Map<string, string>();
	let tools: AntigravityToolDefinition[] = [];
	for (const tool of options.tools ?? []) {
		if (tool.type === "function")
			tools.push({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema as JSONObject,
			});
		else if (tool.id.startsWith(TOOL_ID_PREFIX))
			declared.set(tool.id.slice(TOOL_ID_PREFIX.length), tool.name);
		else
			warnings.push({
				type: "unsupported",
				feature: `provider tool ${tool.id}`,
			});
	}

	const builtins =
		opts.builtinTools === "antigravity"
			? ("antigravity" as const)
			: [...new Set([...(opts.builtinTools ?? []), ...declared.keys()])];
	const profile: AntigravityAgentProfile = {
		...(opts.systemPromptPreset === "antigravity" && {
			preset: "antigravity" as const,
		}),
		...((builtins === "antigravity" || builtins.length) && { tools: builtins }),
	};

	const choice = options.toolChoice?.type;
	if (choice === "none") {
		tools = [];
		if (profile.tools)
			warnings.push({
				type: "unsupported",
				feature: "toolChoice: none",
				details: "Antigravity keeps its own tools for the session",
			});
	} else if (choice === "required" || choice === "tool")
		warnings.push({
			type: "unsupported",
			feature: `toolChoice: ${choice}`,
			details: "Antigravity picks its own tools",
		});

	if (options.responseFormat?.type === "json")
		warnings.push({
			type: "unsupported",
			feature: "responseFormat",
			details: "Antigravity replies in text",
		});

	const parsed = parseModelId(modelId);
	const effort = effortOf(
		parsed.effort,
		options.reasoning,
		opts.effort,
		warnings,
	);
	if (effort && !LEVELS.includes(effort))
		warnings.push({
			type: "unsupported",
			feature: `effort: ${effort}`,
			details: `Antigravity's thinking levels are ${LEVELS.join(", ")}`,
		});

	const transcript = settings.transcript ?? defaultTranscript;
	const ctx: StepContext = {
		profile,
		declared,
		tools,
		config: {
			system: getSystem(options.prompt),
			cwd: opts.cwd ?? "",
			...(opts.additionalDirectories?.length && {
				additionalDirectories: opts.additionalDirectories,
			}),
			mcpServers: Object.entries(opts.mcpServers ?? {}).map(([name, server]) =>
				toMcpServer(name, server),
			),
		},
		model: { family: parsed.family, effort },
		mode: opts.mode,
		includeRawChunks: options.includeRawChunks ?? false,
		warnings,
		abortSignal: options.abortSignal,
		toBlocks: (messages) =>
			toBlocks(messages, {
				convertFile: settings.convertFile,
				warnings,
				transcript,
			}),
	};
	return { ctx, transcript };
}

export function createAntigravityModel({
	modelId,
	defaults,
	settings,
	getHost,
	registry,
}: {
	modelId: AntigravityModelId;
	defaults?: AntigravityOptions;
	settings: AntigravityProviderSettings;
	getHost: () => Promise<AntigravityHost>;
	registry: SessionRegistry;
}): LanguageModelV4 {
	const hooks = {
		register: registry.register,
		unregister: registry.unregister,
		ttlMs: settings.sessionTtlMs ?? 10 * 60_000,
	};

	/** The session a call goes on in: continued, forked, redone, or new. */
	const getSession = async (
		options: LanguageModelV4CallOptions,
		prepared: Awaited<ReturnType<typeof prepare>>,
	): Promise<{ session: Session; route: Route }> => {
		const { ctx, transcript } = prepared;
		const host = await getHost();
		registry.attach(host);
		const prompt = options.prompt;

		const cursor = findCursor(prompt);
		if (cursor) {
			const tail = getTail(prompt, cursor.index + 1);
			const live = registry.get(cursor.sessionId);
			// Where the session is now: it takes what came after.
			if (live?.canContinue(cursor.cursor, ctx)) {
				await live.update(ctx);
				await live.deliver(tail);
				return { session: live, route: "continue" };
			}
			// A session keeps its agent: one of another has to start over.
			const sameAgent =
				(cursor.profile ?? profileKey({})) === profileKey(ctx.profile);
			if (sameAgent && cursor.turnEnd && cursor.messageId) {
				// A turn it finished: a fork after it, then what came after.
				try {
					const session = await Session.open(host, ctx, hooks, {
						sessionId: cursor.sessionId,
						messageId: cursor.messageId,
					});
					await session.begin(await ctx.toBlocks(tail.messages));
					return { session, route: "fork" };
				} catch {}
			} else if (sameAgent && cursor.base) {
				// A turn it was in the middle of: a fork before it, told how
				// it went so far.
				const start = turnStart(prompt, cursor);
				try {
					const session = await Session.open(host, ctx, hooks, {
						sessionId: cursor.sessionId,
						messageId: cursor.base,
					});
					await session.begin(await ctx.toBlocks(prompt.slice(start)));
					return { session, route: "redo" };
				} catch {}
			}
		}

		// A new session, told what came before.
		let start = prompt.length;
		while (start > 0 && prompt[start - 1].role === "user") start--;
		while (start > 0 && prompt[start - 1].role === "system") start--;
		const history = transcript(
			prompt.slice(0, start).filter((message) => message.role !== "system"),
		);
		const turn = prompt.slice(start).filter((m) => m.role === "user");
		const session = await Session.open(host, ctx, hooks);
		await session.begin([
			...(history ? [{ type: "text" as const, text: history }] : []),
			...(await ctx.toBlocks(turn)),
		]);
		return { session, route: "new" };
	};

	return {
		specificationVersion: "v4",
		provider: PROVIDER,
		modelId,
		supportedUrls: {},

		async doStream(options) {
			const prepared = await prepare(modelId, options, settings, defaults);
			const { session, route } = await getSession(options, prepared);
			prepared.ctx.route = route;
			return {
				stream: convertAsyncIteratorToReadableStream(
					session.stream(prepared.ctx),
				),
				request: {
					body: {
						route,
						sessionId: session.sessionId,
						profile: prepared.ctx.profile,
					},
				},
			};
		},

		async doGenerate(options) {
			const { stream, request } = await this.doStream(options);
			const content: LanguageModelV4Content[] = [];
			const blocks = new Map<string, { text: string }>();
			let warnings: SharedV4Warning[] = [];
			let finish:
				| Extract<LanguageModelV4StreamPart, { type: "finish" }>
				| undefined;
			let response: { id?: string; modelId?: string; timestamp?: Date } = {};
			let error: unknown;
			for await (const part of stream) {
				switch (part.type) {
					case "stream-start":
						warnings = part.warnings;
						break;
					case "response-metadata":
						response = { ...response, ...part };
						break;
					case "text-start":
					case "reasoning-start": {
						const block = {
							type: part.type === "text-start" ? "text" : "reasoning",
							text: "",
						} as LanguageModelV4Content & { text: string };
						blocks.set(part.id, block);
						content.push(block);
						break;
					}
					case "text-delta":
					case "reasoning-delta": {
						const block = blocks.get(part.id);
						if (block) block.text += part.delta;
						break;
					}
					case "text-end":
					case "reasoning-end": {
						const block = blocks.get(part.id) as
							| (LanguageModelV4Content & { providerMetadata?: unknown })
							| undefined;
						if (block && part.providerMetadata)
							block.providerMetadata = part.providerMetadata;
						break;
					}
					case "tool-result":
						if (part.preliminary) break;
						content.push(part);
						break;
					case "tool-call":
					case "tool-approval-request":
					case "custom":
						content.push(part);
						break;
					case "error":
						error ??= part.error;
						break;
					case "finish":
						finish = part;
						break;
				}
			}
			if (error && !content.length) throw error;
			return {
				content,
				finishReason: finish?.finishReason ?? {
					unified: "other",
					raw: undefined,
				},
				usage: finish?.usage ?? createNullLanguageModelUsage(),
				providerMetadata: finish?.providerMetadata,
				warnings,
				request,
				response: {
					id: response.id,
					modelId: response.modelId,
					timestamp: response.timestamp,
				},
			};
		},
	};
}
