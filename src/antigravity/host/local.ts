import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
	createServer,
	type Server as HttpServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { findOnPath, resolveProgram } from "../../shared/executable.ts";
import {
	type AntigravityAgentProfile,
	type AntigravityHost,
	type AntigravityModelInfo,
	type AntigravityRequestId,
	type AntigravityServerMessage,
	type AntigravityStatus,
	type AntigravityToolAnswer,
	type AntigravityToolCall,
	type AntigravityToolDefinition,
	CLOSED_METHOD,
	DEFAULT_TOOLS,
	profileKey,
	TOOL_CALL_CLOSED_METHOD,
	TOOL_CALL_METHOD,
	TOOLS_SERVER,
} from "./protocol.ts";

type Env = Record<string, string | undefined>;

export interface AntigravityLocalHostSettings {
	/** The `agy` to run. Defaults to the first on `PATH`, then its installer's. */
	executable?: string;
	/**
	 * The environment `agy` runs in, or how to get it. Defaults to this
	 * process's.
	 */
	env?: Env | (() => Env | Promise<Env>);
	/**
	 * Where `agy` keeps its settings, customizations and conversations
	 * (`--gemini-dir`). Defaults to a directory of its own, `~/.gemini/ai-sdk`,
	 * so none of your own rules, skills, plugins or MCP servers apply; the
	 * sign-in, kept in the OS keyring, is shared. Pass `~/.gemini` to have
	 * them apply (and see your conversations), or on a machine where `agy`
	 * keeps its sign-in in files.
	 */
	geminiDir?: string;
	/** More arguments for `agy acp`, such as `--sandbox`. */
	args?: string[];
	/** How `agy acp` knows its client. */
	clientInfo?: { name: string; version: string };
	/** `agy`'s stderr, for debugging. */
	stderr?: (data: string) => void;
}

/** The ACP methods that open a session in a directory. */
const SESSION_METHODS = new Set([
	"session/new",
	"session/fork",
	"session/resume",
	"session/load",
]);

/** How long a status is trusted, since it may be asked for before every turn. */
const STATUS_MS = { valid: 60_000, invalid: 5_000 };

/** Where Antigravity's installer puts `agy`, beyond `PATH`. */
const KNOWN_PATHS = [
	join(homedir(), ".local", "bin", "agy"),
	"/opt/homebrew/bin/agy",
	"/usr/local/bin/agy",
];

const exec = (file: string, args: string[], env: Env) =>
	new Promise<string>((resolve, reject) =>
		execFile(
			file,
			args,
			{ env: env as NodeJS.ProcessEnv, timeout: 30_000 },
			(error, stdout, stderr) =>
				error
					? reject(new Error(String(stderr || error.message).trim()))
					: resolve(stdout),
		),
	);

class RpcError extends Error {
	readonly code?: number;
	readonly data?: unknown;
	constructor(error: { code?: number; message?: string; data?: unknown }) {
		super(error.message ?? "Antigravity ACP error");
		this.name = "AntigravityRpcError";
		this.code = error.code;
		this.data = error.data;
	}
}

/** One running `agy acp`, spoken to over stdio. */
interface Server {
	key: string;
	child: ChildProcess;
	ready: Promise<void>;
	pending: Map<
		AntigravityRequestId,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>;
	next: number;
	closed: boolean;
}

/** The agent a profile runs, as `agy` reads custom agents. */
const agentFile = (name: string, profile: AntigravityAgentProfile) => {
	const tools =
		profile.tools === "antigravity"
			? profile.preset
				? undefined
				: DEFAULT_TOOLS
			: profile.tools;
	return [
		"---",
		`name: ${name}`,
		"description: An agent driven through the AI SDK.",
		"mainAgent: true",
		"subagent: false",
		"hidden: true",
		...(profile.preset ? [] : ["excludeDefaultComponents: true"]),
		...(tools?.length ? [`tools: ${JSON.stringify(tools)}`] : []),
		"---",
		"",
	].join("\n");
};

/** A call of the caller's tools, waiting on its answer. */
interface Waiting {
	toolsId: string;
	answer: (answer: AntigravityToolAnswer) => void;
}

/**
 * Antigravity on this machine: the installed `agy`, its ACP server started
 * per agent profile on first use, on its own sign-in, with the caller's tools
 * served to it over MCP on localhost. Node and Bun only.
 */
export function createLocalHost(
	settings: AntigravityLocalHostSettings = {},
): AntigravityHost {
	const listeners = new Set<(message: AntigravityServerMessage) => void>();
	const emit = (message: AntigravityServerMessage) => {
		for (const listener of listeners) listener(message);
	};
	const geminiDir = settings.geminiDir ?? join(homedir(), ".gemini", "ai-sdk");

	const getEnv = async (): Promise<Env> => {
		const base =
			typeof settings.env === "function"
				? await settings.env()
				: (settings.env ?? process.env);
		return { ...base };
	};

	let found: Promise<string | undefined> | undefined;
	const findExecutable = async () => {
		const chosen = settings.executable?.trim();
		if (chosen) return await resolveProgram(chosen);
		found ??= (async () => findOnPath("agy", await getEnv(), KNOWN_PATHS))();
		const file = await found;
		// Looked for again next time: it may be installed meanwhile.
		if (!file) found = undefined;
		return file;
	};

	// The caller's tools, over MCP.
	const served = new Map<string, AntigravityToolDefinition[]>();
	const waiting = new Map<string, Waiting>();
	const secret = randomBytes(24).toString("hex");
	let http: Promise<HttpServer> | undefined;

	const reply = (res: ServerResponse, id: unknown, body: object) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
	};

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const match = /^\/mcp\/([\w-]+)$/.exec(req.url ?? "");
		if (!match) return res.writeHead(404).end();
		if (req.headers.authorization !== `Bearer ${secret}`)
			return res.writeHead(401).end();
		if (req.method !== "POST") return res.writeHead(405).end();
		const toolsId = match[1];
		let body = "";
		for await (const chunk of req) body += chunk;
		let message: any;
		try {
			message = JSON.parse(body);
		} catch {
			return res.writeHead(400).end();
		}
		if (message.id === undefined || message.id === null)
			return res.writeHead(202).end();
		const tools = served.get(toolsId);
		if (!tools)
			return reply(res, message.id, {
				error: { code: -32001, message: "These tools are gone." },
			});
		switch (message.method) {
			case "initialize":
				return reply(res, message.id, {
					result: {
						protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "ai-sdk", version: "1.0.0" },
					},
				});
			case "ping":
				return reply(res, message.id, { result: {} });
			case "tools/list":
				return reply(res, message.id, {
					result: {
						tools: tools.map((tool) => ({
							name: tool.name,
							...(tool.description && { description: tool.description }),
							inputSchema: tool.inputSchema,
							_meta: { "antigravity/alwaysLoad": true },
						})),
					},
				});
			case "tools/call": {
				const callId = randomUUID();
				const params = message.params ?? {};
				let done = false;
				waiting.set(callId, {
					toolsId,
					answer: (answer) => {
						if (done) return;
						done = true;
						reply(res, message.id, { result: answer });
					},
				});
				res.on("close", () => {
					if (!waiting.delete(callId) || done) return;
					done = true;
					emit({
						server: "",
						method: TOOL_CALL_CLOSED_METHOD,
						params: { callId },
					});
				});
				emit({
					server: "",
					method: TOOL_CALL_METHOD,
					params: {
						callId,
						toolsId,
						sessionId: params._meta?.["antigravity.google/conversation_id"],
						name: params.name,
						input: params.arguments ?? {},
					} satisfies AntigravityToolCall,
				});
				return;
			}
			default:
				return reply(res, message.id, {
					error: { code: -32601, message: `No method ${message.method}` },
				});
		}
	};

	const getHttp = () =>
		(http ??= new Promise<HttpServer>((resolve, reject) => {
			const server = createServer((req, res) => {
				handle(req, res).catch(() => {
					if (!res.headersSent) res.writeHead(500);
					res.end();
				});
			});
			server.on("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.unref();
				resolve(server);
			});
		}));

	// The ACP servers, by profile.
	const servers = new Map<string, Server>();

	const write = (target: Server, message: unknown) => {
		target.child.stdin?.write(
			`${JSON.stringify({ jsonrpc: "2.0", ...(message as object) })}\n`,
		);
	};

	const send = (target: Server, method: string, params: unknown) =>
		new Promise<unknown>((resolve, reject) => {
			if (target.closed)
				return reject(new Error("The Antigravity ACP server has stopped."));
			const id = target.next++;
			target.pending.set(id, { resolve, reject });
			write(target, { id, method, params });
		});

	const start = async (profile: AntigravityAgentProfile): Promise<Server> => {
		const key = profileKey(profile);
		const file = await findExecutable();
		if (!file)
			throw new Error("Antigravity isn't installed: no `agy` was found.");
		const args = ["acp", "--gemini-dir", geminiDir];
		// The default agent is Antigravity's own, with all of its tools.
		if (
			!(profile.preset && (profile.tools ?? "antigravity") === "antigravity")
		) {
			const name = `ai-sdk-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
			const dir = join(geminiDir, "config", "agents");
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, `${name}.md`), agentFile(name, profile));
			args.push("--agent", name);
		}
		const child = spawn(file, [...args, ...(settings.args ?? [])], {
			env: (await getEnv()) as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const target: Server = {
			key,
			child,
			ready: Promise.resolve(),
			pending: new Map(),
			next: 1,
			closed: false,
		};
		child.stderr?.on("data", (data) => settings.stderr?.(String(data)));
		createInterface({ input: child.stdout as NodeJS.ReadableStream }).on(
			"line",
			(line) => {
				let message: any;
				try {
					message = JSON.parse(line);
				} catch {
					return;
				}
				if (message.method === undefined && message.id !== undefined) {
					const call = target.pending.get(message.id);
					target.pending.delete(message.id);
					if (message.error) call?.reject(new RpcError(message.error));
					else call?.resolve(message.result);
					return;
				}
				if (typeof message.method === "string")
					emit({
						server: key,
						method: message.method,
						params: message.params,
						...(message.id !== undefined && { id: message.id }),
					});
			},
		);
		const stop = (error: Error) => {
			if (target.closed) return;
			target.closed = true;
			if (servers.get(key) === target) servers.delete(key);
			for (const call of target.pending.values()) call.reject(error);
			target.pending.clear();
			emit({
				server: key,
				method: CLOSED_METHOD,
				params: { message: error.message },
			});
		};
		child.on("error", (error) => stop(error));
		child.on("exit", (code, signal) =>
			stop(
				new Error(
					`The Antigravity ACP server stopped (${signal ?? `exit code ${code}`}).`,
				),
			),
		);
		const info = settings.clientInfo ?? { name: "ai-sdk", version: "1.0.0" };
		target.ready = (async () => {
			await send(target, "initialize", {
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: info,
			});
		})();
		target.ready.catch(() => target.child.kill());
		return target;
	};

	const starting = new Map<string, Promise<Server>>();
	const getServer = async (profile: AntigravityAgentProfile) => {
		const key = profileKey(profile);
		const live = servers.get(key);
		if (live && !live.closed) {
			await live.ready;
			return live;
		}
		let pending = starting.get(key);
		if (!pending) {
			pending = start(profile).finally(() => starting.delete(key));
			starting.set(key, pending);
		}
		const target = await pending;
		servers.set(key, target);
		await target.ready;
		return target;
	};

	let status: { value: AntigravityStatus; at: number } | undefined;

	return {
		async status() {
			if (
				status &&
				Date.now() - status.at <
					(status.value.loggedIn ? STATUS_MS.valid : STATUS_MS.invalid)
			)
				return status.value;
			let value: AntigravityStatus;
			const file = await findExecutable();
			if (!file) value = { installed: false, loggedIn: false };
			else {
				const env = await getEnv();
				const version = await exec(file, ["--version"], env)
					.then((out) => out.trim().split(/\s+/).at(-1))
					.catch(() => undefined);
				try {
					const out = await exec(file, ["models"], env);
					const models = out
						.split("\n")
						.map((line) => line.split("\t"))
						.filter((cells) => cells.length >= 2 && cells[0].trim())
						.map(
							([id, name]): AntigravityModelInfo => ({
								id: id.trim(),
								name: name.trim(),
							}),
						);
					value = models.length
						? { installed: true, loggedIn: true, version, models }
						: {
								installed: true,
								loggedIn: false,
								version,
								error: out.trim() || "No models were offered.",
							};
				} catch (error) {
					value = {
						installed: true,
						loggedIn: false,
						version,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
			status = { value, at: Date.now() };
			return value;
		},

		async request(profile, method, params) {
			// ACP takes a session's directory as an absolute path.
			const value =
				SESSION_METHODS.has(method) &&
				params &&
				typeof params === "object" &&
				!(params as { cwd?: string }).cwd
					? { ...params, cwd: homedir() }
					: params;
			return send(await getServer(profile), method, value);
		},

		async notify(profile, method, params) {
			write(await getServer(profile), { method, params });
		},

		async respond(server, id, response) {
			const target = servers.get(server);
			if (target && !target.closed) write(target, { id, ...response });
		},

		listen(handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},

		async serveTools(id, tools) {
			served.set(id, tools);
			const server = await getHttp();
			const { port } = server.address() as AddressInfo;
			return {
				type: "http",
				name: TOOLS_SERVER,
				url: `http://127.0.0.1:${port}/mcp/${id}`,
				headers: [{ name: "Authorization", value: `Bearer ${secret}` }],
			};
		},

		async unserveTools(id) {
			served.delete(id);
			for (const [callId, call] of waiting)
				if (call.toolsId === id) {
					waiting.delete(callId);
					call.answer({
						content: [{ type: "text", text: "Interrupted." }],
						isError: true,
					});
				}
		},

		async answerTool(callId, answer) {
			const call = waiting.get(callId);
			waiting.delete(callId);
			call?.answer(answer);
		},
	};
}
