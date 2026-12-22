import type {
	LanguageModelV4CallOptions,
	LanguageModelV4Message,
	LanguageModelV4Prompt,
	LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import {
	connectAntigravityHost,
	serveAntigravityHost,
} from "#antigravity/host/channel.ts";
import {
	type AntigravityChannelMessage,
	type AntigravityHost,
	type AntigravityServerMessage,
	type AntigravityToolAnswer,
	profileKey,
	TOOL_CALL_METHOD,
} from "#antigravity/index.ts";
import { parseModelId } from "#antigravity/model.ts";
import { createAntigravity } from "#antigravity/provider.ts";
import { DEADLINE_MS } from "#antigravity/session.ts";

interface Call {
	profile: string;
	method: string;
	params: any;
}

const CONFIG = [
	{ id: "model", currentValue: "gemini-helium" },
	{ id: "thought_level", currentValue: "high" },
	{ id: "mode", currentValue: "default" },
];

/** A host that records what it is asked and emits what a test says. */
const fakeHost = () => {
	const calls: Call[] = [];
	const notified: Call[] = [];
	const responses: { server: string; id: unknown; response: any }[] = [];
	const answers = new Map<string, AntigravityToolAnswer>();
	const served = new Map<string, unknown[]>();
	const turns: ((result: unknown) => void)[] = [];
	let handler: ((message: AntigravityServerMessage) => void) | undefined;
	let sessions = 0;
	const host: AntigravityHost = {
		status: async () => ({ installed: true, loggedIn: true }),
		async request(profile, method, params) {
			calls.push({ profile: profileKey(profile), method, params });
			switch (method) {
				case "session/new":
				case "session/fork":
					return { sessionId: `s${++sessions}`, configOptions: CONFIG };
				case "session/resume":
					return { configOptions: CONFIG };
				case "session/prompt":
					return new Promise((resolve) => turns.push(resolve));
				default:
					return {};
			}
		},
		notify: async (profile, method, params) => {
			notified.push({ profile: profileKey(profile), method, params });
		},
		respond: async (server, id, response) => {
			responses.push({ server, id, response });
		},
		listen: (listener) => {
			handler = listener;
			return () => {};
		},
		serveTools: async (id, tools) => {
			served.set(id, tools);
			return {
				type: "http",
				name: "tools",
				url: `http://127.0.0.1:1/mcp/${id}`,
				headers: [],
			};
		},
		unserveTools: async (id) => {
			served.delete(id);
		},
		answerTool: async (callId, answer) => {
			answers.set(callId, answer);
		},
	};
	const emit = (...messages: AntigravityServerMessage[]) => {
		for (const message of messages) handler?.(message);
	};
	const sent = (method: string) =>
		calls.filter((call) => call.method === method);
	/** Ends the oldest turn still running. */
	const endTurn = (stopReason = "end_turn") => turns.shift()?.({ stopReason });
	return {
		host,
		calls,
		notified,
		responses,
		answers,
		served,
		emit,
		sent,
		endTurn,
	};
};

const SERVER = profileKey({});

/** Session updates of a session, as `agy acp` sends them. */
const on = (sessionId: string, server = SERVER) => {
	const update = (update: any): AntigravityServerMessage => ({
		server,
		method: "session/update",
		params: { sessionId, update },
	});
	return {
		text: (text: string, messageId = "step-1") =>
			update({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text },
				messageId,
			}),
		thought: (text: string, messageId = "step-1") =>
			update({
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text },
				messageId,
			}),
		usage: (inputTokens: number, outputTokens: number) =>
			update({
				sessionUpdate: "usage_update",
				used: inputTokens + outputTokens,
				size: 1_000_000,
				_meta: {
					antigravity: {
						turnUsage: {
							inputTokens,
							outputTokens,
							cachedReadTokens: 0,
							cachedWriteTokens: 0,
							thoughtTokens: 2,
						},
					},
				},
			}),
		toolCall: (toolCallId: string, name: string, rawInput: unknown) =>
			update({
				sessionUpdate: "tool_call",
				toolCallId,
				name,
				status: "in_progress",
				rawInput,
			}),
		toolDone: (toolCallId: string, rawOutput: unknown, status = "completed") =>
			update({
				sessionUpdate: "tool_call_update",
				toolCallId,
				status,
				rawOutput,
			}),
		permission: (
			id: number,
			toolCallId: string,
			name: string,
		): AntigravityServerMessage => ({
			server,
			id,
			method: "session/request_permission",
			params: {
				sessionId,
				toolCall: { toolCallId, name, rawInput: { Path: "/x" } },
				options: [
					{ optionId: "allow", kind: "allow_once" },
					{ optionId: "deny", kind: "reject_once" },
				],
			},
		}),
		mcp: (
			callId: string,
			name: string,
			input: unknown,
			toolsId: string,
		): AntigravityServerMessage => ({
			server: "",
			method: TOOL_CALL_METHOD,
			params: { callId, toolsId, sessionId, name, input },
		}),
	};
};

const read = async (stream: ReadableStream<LanguageModelV4StreamPart>) => {
	const parts: LanguageModelV4StreamPart[] = [];
	for await (const part of stream) parts.push(part);
	return parts;
};

/** Lets the provider's awaits settle. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const user = (text: string): LanguageModelV4Message => ({
	role: "user",
	content: [{ type: "text", text }],
});

const weather = {
	type: "function" as const,
	name: "get_weather",
	description: "The weather",
	inputSchema: {
		type: "object",
		properties: { city: { type: "string" } },
	} as any,
};

const call = (
	prompt: LanguageModelV4Prompt,
	extra: Partial<LanguageModelV4CallOptions> = {},
): LanguageModelV4CallOptions => ({ prompt, ...extra });

/** The parts' assistant message, as the AI SDK keeps it for the next call. */
const toMessage = (
	parts: LanguageModelV4StreamPart[],
): LanguageModelV4Message => {
	const content: any[] = [];
	const texts = new Map<string, any>();
	for (const part of parts) {
		if (part.type === "text-start" || part.type === "reasoning-start") {
			const block = {
				type: part.type === "text-start" ? "text" : "reasoning",
				text: "",
			};
			texts.set(part.id, block);
			content.push(block);
		} else if (part.type === "text-delta" || part.type === "reasoning-delta")
			texts.get(part.id).text += part.delta;
		else if (part.type === "text-end" || part.type === "reasoning-end")
			texts.get(part.id).providerOptions = part.providerMetadata;
		else if (part.type === "tool-call")
			content.push({
				type: "tool-call",
				toolCallId: part.toolCallId,
				toolName: part.toolName,
				input: JSON.parse(part.input),
				...(part.providerExecuted && { providerExecuted: true }),
				providerOptions: part.providerMetadata,
			});
	}
	return { role: "assistant", content };
};

/** The route a call took, as its request says. */
const routeOf = (result: { request?: { body?: unknown } }) =>
	(result.request?.body as { route?: string } | undefined)?.route;

const finishOf = (parts: LanguageModelV4StreamPart[]) =>
	parts.find((part) => part.type === "finish") as Extract<
		LanguageModelV4StreamPart,
		{ type: "finish" }
	>;

describe("antigravity provider", () => {
	it("opens a barebones session with the call's instructions and tools", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium-low");
		const { stream } = await model.doStream(
			call([{ role: "system", content: "Be terse." }, user("Hi")], {
				tools: [weather],
			}),
		);
		const s = on("s1");
		fake.emit(s.thought("Thinking"), s.text("Hello"), s.usage(100, 10));
		fake.endTurn();
		const parts = await read(stream);

		const [created] = fake.sent("session/new");
		expect(created.profile).toBe(SERVER);
		expect(created.params.mcpServers[0].url).toMatch(/\/mcp\//);
		expect(created.params._meta.antigravity).toEqual({
			systemPrompt: { append: "Be terse." },
			eagerMcpServers: ["tools"],
		});
		expect([...fake.served.values()][0]).toEqual([
			{
				name: "get_weather",
				description: "The weather",
				inputSchema: weather.inputSchema,
			},
		]);
		// The family is the account's default; the level isn't.
		expect(fake.sent("session/set_config_option").map((c) => c.params)).toEqual(
			[{ sessionId: "s1", configId: "thought_level", value: "low" }],
		);
		expect(fake.sent("session/prompt")[0].params.prompt).toEqual([
			{ type: "text", text: "Hi" },
		]);
		expect(parts.map((p) => p.type)).toEqual([
			"stream-start",
			"response-metadata",
			"reasoning-start",
			"reasoning-delta",
			"reasoning-end",
			"text-start",
			"text-delta",
			"text-end",
			"custom",
			"finish",
		]);
		const end = parts.find((p) => p.type === "text-end") as any;
		expect(end.providerMetadata.antigravity).toMatchObject({
			sessionId: "s1",
			cursor: "1#1",
			messageId: "step-1",
			turnEnd: true,
		});
		const finish = finishOf(parts);
		expect(finish.finishReason.unified).toBe("stop");
		expect(finish.usage.inputTokens.total).toBe(100);
		expect(finish.usage.outputTokens.reasoning).toBe(2);
	});

	it("hands the caller's tool calls back one step at a time", async () => {
		const fake = fakeHost();
		const antigravity = createAntigravity({ host: fake.host });
		const model = antigravity("gemini-helium");
		const prompt: LanguageModelV4Prompt = [user("Weather in Paris and Tokyo?")];
		const first = await model.doStream(call(prompt, { tools: [weather] }));
		const toolsId = [...fake.served.keys()][0];
		const s = on("s1");
		fake.emit(
			s.thought("Two calls"),
			s.usage(100, 10),
			s.toolCall("c1", "mcp_tools_get_weather", {
				city: "Paris",
				toolSummary: "Paris",
			}),
			s.permission(1, "c1", "mcp_tools_get_weather"),
			s.mcp("m1", "get_weather", { city: "Paris" }, toolsId),
		);
		const step1 = await read(first.stream);
		await tick();
		// Its own calls are allowed: the caller decides by answering them.
		expect(fake.responses[0].response).toEqual({
			result: { outcome: { outcome: "selected", optionId: "allow" } },
		});
		const call1 = step1.find((p) => p.type === "tool-call") as any;
		expect(call1).toMatchObject({
			toolCallId: "c1",
			toolName: "get_weather",
			input: JSON.stringify({ city: "Paris" }),
		});
		expect(call1.providerExecuted).toBeUndefined();
		expect(finishOf(step1).finishReason.unified).toBe("tool-calls");
		expect(
			(finishOf(step1).providerMetadata as any).antigravity.awaiting,
		).toEqual(["tools"]);

		prompt.push(toMessage(step1), {
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c1",
					toolName: "get_weather",
					output: { type: "text", value: "Rainy" },
				},
			],
		});
		const second = await model.doStream(call(prompt, { tools: [weather] }));
		expect(fake.answers.get("m1")).toEqual({
			content: [{ type: "text", text: "Rainy" }],
		});
		// The batch's next call comes once the first is answered.
		fake.emit(
			s.toolDone("c1", "Rainy"),
			s.toolCall("c2", "mcp_tools_get_weather", { city: "Tokyo" }),
			s.mcp("m2", "get_weather", { city: "Tokyo" }, toolsId),
		);
		const step2 = await read(second.stream);
		expect(step2.find((p) => p.type === "tool-call")).toMatchObject({
			toolCallId: "c2",
		});
		expect(finishOf(step2).usage.inputTokens.total).toBe(0);
		expect(fake.sent("session/new")).toHaveLength(1);
		expect(routeOf(second)).toBe("continue");

		prompt.push(toMessage(step2), {
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c2",
					toolName: "get_weather",
					output: { type: "text", value: "Sunny" },
				},
			],
		});
		const third = await model.doStream(call(prompt, { tools: [weather] }));
		fake.emit(s.text("Rainy, then sunny.", "step-4"), s.usage(250, 20));
		fake.endTurn();
		const step3 = await read(third.stream);
		expect(finishOf(step3).finishReason.unified).toBe("stop");
		expect(finishOf(step3).usage.inputTokens.total).toBe(150);
		expect(fake.sent("session/prompt")).toHaveLength(1);
	});

	it("streams its own tools and asks the caller to approve them", async () => {
		const fake = fakeHost();
		const antigravity = createAntigravity({ host: fake.host });
		const model = antigravity("gemini-helium");
		const tools = [
			{
				type: "provider" as const,
				id: "antigravity.read_file" as const,
				name: "read",
				args: {},
			},
		];
		const prompt: LanguageModelV4Prompt = [user("Read /x")];
		const first = await model.doStream(call(prompt, { tools }));
		const server = profileKey({ tools: ["read_file"] });
		expect(fake.sent("session/new")[0].profile).toBe(server);
		expect(fake.sent("session/new")[0].params.mcpServers).toEqual([]);
		const s = on("s1", server);
		fake.emit(
			s.usage(100, 10),
			s.toolCall("r1", "read_file", { Path: "/x" }),
			s.permission(7, "r1", "read_file"),
		);
		const step1 = await read(first.stream);
		expect(step1.filter((p) => p.type.startsWith("tool"))).toMatchObject([
			{ type: "tool-call", toolName: "read", providerExecuted: true },
			{ type: "tool-approval-request", approvalId: "r1", toolCallId: "r1" },
		]);

		prompt.push(toMessage(step1), {
			role: "tool",
			content: [
				{ type: "tool-approval-response", approvalId: "r1", approved: true },
			],
		});
		const second = await model.doStream(call(prompt, { tools }));
		expect(fake.responses.at(-1)).toEqual({
			server,
			id: 7,
			response: {
				result: { outcome: { outcome: "selected", optionId: "allow" } },
			},
		});
		fake.emit(
			s.toolDone("r1", "secret"),
			s.text("It says secret.", "step-3"),
			s.usage(200, 20),
		);
		fake.endTurn();
		const step2 = await read(second.stream);
		expect(step2.find((p) => p.type === "tool-result")).toMatchObject({
			toolCallId: "r1",
			toolName: "read",
			result: "secret",
		});
		expect(finishOf(step2).finishReason.unified).toBe("stop");
	});

	it("ends a step of only its own tools when the next model call starts", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium");
		const tools = [
			{
				type: "provider" as const,
				id: "antigravity.run_command" as const,
				name: "run",
				args: {},
			},
		];
		const prompt: LanguageModelV4Prompt = [user("ls")];
		const first = await model.doStream(
			call(prompt, { tools, toolChoice: { type: "auto" } }),
		);
		const s = on("s1", profileKey({ tools: ["run_command"] }));
		fake.emit(
			s.usage(100, 10),
			s.toolCall("r1", "run_command", { CommandLine: "ls" }),
			s.toolDone("r1", "a b"),
			s.thought("Next", "step-3"),
			s.text("a and b", "step-3"),
			s.usage(200, 20),
		);
		fake.endTurn();
		const step1 = await read(first.stream);
		expect(step1.map((p) => p.type)).not.toContain("text-delta");
		expect(finishOf(step1).finishReason.unified).toBe("tool-calls");
		expect(
			(finishOf(step1).providerMetadata as any).antigravity.awaiting,
		).toEqual(["continue"]);

		prompt.push(toMessage(step1));
		const second = await model.doStream(call(prompt, { tools }));
		const step2 = await read(second.stream);
		expect(
			step2.filter((p) => p.type === "text-delta").map((p: any) => p.delta),
		).toEqual(["a and b"]);
		expect(finishOf(step2).finishReason.unified).toBe("stop");
		expect(finishOf(step2).usage.inputTokens.total).toBe(100);
	});

	it("resumes in place when the instructions change between turns", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium");
		const prompt: LanguageModelV4Prompt = [
			{ role: "system", content: "English." },
			user("Hi"),
		];
		const first = await model.doStream(call(prompt));
		const s = on("s1");
		fake.emit(s.text("Hello"), s.usage(10, 1));
		fake.endTurn();
		prompt.push(toMessage(await read(first.stream)), user("Again"));
		prompt[0] = { role: "system", content: "French." };
		const second = await model.doStream(call(prompt));
		expect(fake.sent("session/resume")[0].params).toMatchObject({
			sessionId: "s1",
			_meta: { antigravity: { systemPrompt: { append: "French." } } },
		});
		expect(fake.sent("session/prompt")[1].params).toEqual({
			sessionId: "s1",
			prompt: [{ type: "text", text: "Again" }],
		});
		fake.emit(s.text("Bonjour", "step-3"), s.usage(20, 2));
		fake.endTurn();
		await read(second.stream);
		expect(routeOf(second)).toBe("continue");
	});

	it("forks a saved session after the turn the conversation left it in", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium");
		const prompt: LanguageModelV4Prompt = [user("Hi")];
		const first = await model.doStream(call(prompt));
		const s = on("s1");
		fake.emit(s.text("Hello", "step-1"), s.usage(10, 1));
		fake.endTurn();
		prompt.push(toMessage(await read(first.stream)), user("Again"));

		// Another provider: nothing open.
		const later = createAntigravity({ host: fake.host })("gemini-helium");
		const second = await later.doStream(call(prompt));
		const [fork] = fake.sent("session/fork");
		expect(fork.params.sessionId).toBe("s1");
		expect(fork.params._meta.jetbrains.air.fork).toEqual({
			messageId: "step-1",
		});
		expect(fake.sent("session/prompt")[1].params).toEqual({
			sessionId: "s2",
			prompt: [{ type: "text", text: "Again" }],
		});
		fake.emit(on("s2").text("Hi again", "step-3"), on("s2").usage(20, 2));
		fake.endTurn();
		const parts = await read(second.stream);
		expect(routeOf(second)).toBe("fork");
		expect((finishOf(parts).providerMetadata as any).antigravity).toMatchObject(
			{
				sessionId: "s2",
				base: "step-1",
			},
		);
	});

	it("redoes a turn it was in the middle of from the turn before", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium");
		const prompt: LanguageModelV4Prompt = [user("Hi")];
		let stream = (await model.doStream(call(prompt, { tools: [weather] })))
			.stream;
		const s = on("s1");
		fake.emit(s.text("Hello", "step-1"), s.usage(10, 1));
		fake.endTurn();
		prompt.push(toMessage(await read(stream)), user("Weather?"));
		stream = (await model.doStream(call(prompt, { tools: [weather] }))).stream;
		const toolsId = [...fake.served.keys()][0];
		fake.emit(
			s.usage(20, 2),
			s.toolCall("c1", "mcp_tools_get_weather", { city: "Paris" }),
			s.mcp("m1", "get_weather", { city: "Paris" }, toolsId),
		);
		prompt.push(toMessage(await read(stream)), {
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c1",
					toolName: "get_weather",
					output: { type: "text", value: "Rainy" },
				},
			],
		});

		const later = createAntigravity({ host: fake.host })("gemini-helium");
		const redo = await later.doStream(call(prompt, { tools: [weather] }));
		const [fork] = fake.sent("session/fork");
		expect(fork.params._meta.jetbrains.air.fork).toEqual({
			messageId: "step-1",
		});
		const blocks = fake.sent("session/prompt").at(-1)?.params.prompt;
		expect(blocks[0]).toEqual({ type: "text", text: "Weather?" });
		expect(blocks[1].text).toContain("[called get_weather:");
		expect(blocks[1].text).toContain("[get_weather returned: Rainy]");
		expect(routeOf(redo)).toBe("redo");
	});

	it("starts over with a transcript when there is no session to go on", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("default");
		await model.doStream(
			call([
				user("Hi"),
				{ role: "assistant", content: [{ type: "text", text: "Hey" }] },
				user("Again"),
			]),
		);
		const blocks = fake.sent("session/prompt")[0].params.prompt;
		expect(blocks[0].text).toContain("<conversation_history>");
		expect(blocks[0].text).toContain("Hey");
		expect(blocks[1]).toEqual({ type: "text", text: "Again" });
		expect(fake.sent("session/set_config_option")).toHaveLength(0);
	});

	it("cancels a turn before Antigravity gives up on a call, and sends its result later", async () => {
		vi.useFakeTimers();
		try {
			const fake = fakeHost();
			const model = createAntigravity({ host: fake.host })("gemini-helium");
			const prompt: LanguageModelV4Prompt = [user("Weather?")];
			const first = await model.doStream(call(prompt, { tools: [weather] }));
			const toolsId = [...fake.served.keys()][0];
			const s = on("s1");
			fake.emit(
				s.usage(10, 1),
				s.toolCall("c1", "mcp_tools_get_weather", { city: "Paris" }),
				s.mcp("m1", "get_weather", { city: "Paris" }, toolsId),
			);
			const step1 = await read(first.stream);
			await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
			expect(fake.notified).toEqual([
				{
					profile: SERVER,
					method: "session/cancel",
					params: { sessionId: "s1" },
				},
			]);
			fake.emit(s.toolDone("c1", "Canceled", "failed"));
			fake.endTurn("cancelled");
			await vi.advanceTimersByTimeAsync(0);

			prompt.push(toMessage(step1), {
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolCallId: "c1",
						toolName: "get_weather",
						output: { type: "text", value: "Rainy" },
					},
				],
			});
			const second = await model.doStream(call(prompt, { tools: [weather] }));
			expect(fake.answers.has("m1")).toBe(false);
			const late = fake.sent("session/prompt")[1].params.prompt[0].text;
			expect(late).toContain("[get_weather returned: Rainy]");
			fake.emit(s.text("Rainy.", "step-4"), s.usage(30, 3));
			fake.endTurn();
			const step2 = await read(second.stream);
			expect(finishOf(step2).finishReason.unified).toBe("stop");
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses calls the next call left unanswered", async () => {
		const fake = fakeHost();
		const model = createAntigravity({ host: fake.host })("gemini-helium");
		const prompt: LanguageModelV4Prompt = [user("Weather?")];
		const first = await model.doStream(call(prompt, { tools: [weather] }));
		const toolsId = [...fake.served.keys()][0];
		const s = on("s1");
		fake.emit(
			s.usage(10, 1),
			s.toolCall("c1", "mcp_tools_get_weather", {}),
			s.mcp("m1", "get_weather", {}, toolsId),
		);
		prompt.push(toMessage(await read(first.stream)), user("Never mind."));
		await model.doStream(call(prompt, { tools: [weather] }));
		expect(fake.answers.get("m1")).toEqual({
			content: [{ type: "text", text: "No result was given." }],
			isError: true,
		});
	});

	it("parses model ids", () => {
		expect(parseModelId("default")).toEqual({});
		expect(parseModelId("gemini-helium")).toEqual({ family: "gemini-helium" });
		expect(parseModelId("gemini-4-hydrogen-xhigh")).toEqual({
			family: "gemini-4-hydrogen",
			effort: "xhigh",
		});
	});

	it("relays a host over a channel", async () => {
		const fake = fakeHost();
		const a = new Set<(m: AntigravityChannelMessage) => void>();
		const b = new Set<(m: AntigravityChannelMessage) => void>();
		const end = (from: typeof a, to: typeof b) => ({
			post: (message: AntigravityChannelMessage) => {
				for (const handler of to) handler(structuredClone(message));
			},
			listen: (handler: (m: AntigravityChannelMessage) => void) => {
				from.add(handler);
				return () => from.delete(handler);
			},
		});
		serveAntigravityHost(fake.host, end(a, b));
		const remote = connectAntigravityHost(end(b, a));
		const seen: AntigravityServerMessage[] = [];
		remote.listen((message) => seen.push(message));
		expect(await remote.request({}, "session/new", { cwd: "/" })).toMatchObject(
			{
				sessionId: "s1",
			},
		);
		fake.emit(on("s1").text("Hi"));
		expect(seen[0].params.update.content.text).toBe("Hi");
		await remote.answerTool("m1", { content: [] });
		expect(fake.answers.get("m1")).toEqual({ content: [] });
	});
});
