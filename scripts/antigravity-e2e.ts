/**
 * Drives the Antigravity provider against the real `agy acp` through
 * `streamText`, one step per call, as a caller with its own tool loop does:
 * `node scripts/antigravity-e2e.ts [cwd]`. Uses the `agy` CLI's sign-in;
 * `MODEL` picks the model (`gemini-helium`), `GEMINI_DIR` where `agy` keeps
 * its data (a temporary directory), and `LATE=1` answers one tool call after
 * Antigravity's three-minute limit.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { type ModelMessage, streamText, tool } from "ai";
import { z } from "zod";
import { createLocalHost } from "#antigravity/local.ts";
import { createAntigravity } from "#antigravity/provider.ts";

const cwd = process.argv[2] ?? "/tmp/antigravity-e2e";
const modelId = process.env.MODEL ?? "gemini-helium";
const geminiDir = process.env.GEMINI_DIR ?? "/tmp/antigravity-e2e-gemini";
await mkdir(cwd, { recursive: true });
await writeFile(`${cwd}/notes.txt`, "The secret word is marmalade.\n");

const make = () =>
	createAntigravity({
		host: createLocalHost({
			geminiDir,
			...(process.env.DEBUG && {
				stderr: (data: string) => process.stderr.write(data),
			}),
		}),
	});

let system = `You are terse. Use the tools you are given. You work in ${cwd}.`;
let lateOnce = process.env.LATE === "1";

const tools = {
	get_weather: tool({
		description: "The weather in a city",
		inputSchema: z.object({ city: z.string() }),
	}),
	read_file: make().tools.readFile({}),
};

/** Runs the conversation on until Antigravity is done with the turn. */
async function turn(
	antigravity: ReturnType<typeof createAntigravity>,
	messages: ModelMessage[],
	label: string,
	options: { abortAfterMs?: number } = {},
) {
	for (let step = 0; step < 12; step++) {
		const abort = new AbortController();
		if (options.abortAfterMs)
			setTimeout(() => abort.abort(), options.abortAfterMs);
		const result = streamText({
			model: antigravity(modelId),
			system,
			messages,
			tools,
			...(process.env.EFFORT && { reasoning: process.env.EFFORT as "low" }),
			abortSignal: abort.signal,
			providerOptions: { antigravity: { cwd } },
		});
		const seen: string[] = [];
		for await (const part of result.fullStream) {
			if (part.type === "text-delta") process.stdout.write(part.text);
			else if (part.type === "error") console.error("\n[error]", part.error);
			else if (part.type === "abort") seen.push("abort");
			else if (
				[
					"tool-call",
					"tool-result",
					"tool-error",
					"tool-approval-request",
				].includes(part.type)
			)
				seen.push(`${part.type}:${"toolName" in part ? part.toolName : ""}`);
		}
		if (abort.signal.aborted) {
			console.log(`\n[${label} step ${step}] aborted ${seen.join(" ")}`);
			return;
		}
		const finish = await result.finishReason;
		const metadata = (await result.providerMetadata)?.antigravity;
		const usage = await result.usage;
		console.log(
			`\n[${label} step ${step}] ${metadata?.route} ${finish} awaiting=${JSON.stringify(metadata?.awaiting)} session=${String(metadata?.sessionId).slice(0, 8)} cursor=${metadata?.cursor} in=${usage.inputTokens} out=${usage.outputTokens} ${seen.join(" ")}`,
		);
		messages.push(...(await result.response).messages);

		// The caller's part of the loop: its tools, and approvals.
		const content = (await result.content) ?? [];
		const replies: any[] = [];
		for (const part of content) {
			if (
				part.type === "tool-call" &&
				!part.providerExecuted &&
				part.toolName === "get_weather"
			) {
				if (lateOnce) {
					lateOnce = false;
					console.log("[late] answering in 200s");
					await new Promise((resolve) => setTimeout(resolve, 200_000));
				}
				replies.push({
					type: "tool-result",
					toolCallId: part.toolCallId,
					toolName: part.toolName,
					output: {
						type: "text",
						value: `Rainy and 9C in ${(part.input as any).city}`,
					},
				});
			}
			if (part.type === "tool-approval-request")
				replies.push({
					type: "tool-approval-response",
					approvalId: part.approvalId,
					approved: true,
					providerExecuted: true,
				});
		}
		if (replies.length) messages.push({ role: "tool", content: replies });
		if (finish !== "tool-calls") return;
	}
}

const antigravity = make();
const status = await antigravity.status();
console.log(
	`[status] installed=${status.installed} loggedIn=${status.loggedIn} version=${status.version} models=${status.models?.map((m) => m.id).join(",")}${status.error ? ` error=${status.error}` : ""}`,
);

const messages: ModelMessage[] = [
	{
		role: "user",
		content:
			"Call get_weather for Paris and Tokyo, and read notes.txt. Then reply in one sentence with the weather and the secret word.",
	},
];
await turn(antigravity, messages, "A");

messages.push({
	role: "user",
	content: "Which city was it rainy in first? One word.",
});
await turn(antigravity, messages, "B");

// New instructions: the open session takes them in place.
system = `You are terse. Use the tools you are given. You work in ${cwd}. Reply in French.`;
messages.push({ role: "user", content: "What was the secret word? One word." });
await turn(antigravity, messages, "C");
await antigravity.close();

// A new provider has no open session: the next turn forks the saved one.
const later = make();
messages.push({ role: "user", content: "And the second city? One word." });
await turn(later, messages, "D");

// Aborted mid-reply: the turn is cancelled, and what it said is dropped.
const before = messages.length;
messages.push({
	role: "user",
	content: "Write a 1000-word story about the weather, without using tools.",
});
await turn(later, messages, "E", { abortAfterMs: 4000 });
messages.length = before;

// The session went further than the conversation did: a fork before it.
messages.push({
	role: "user",
	content: "How many cities did you check the weather for? One digit.",
});
await turn(later, messages, "F");
await later.close();
process.exit(0);
