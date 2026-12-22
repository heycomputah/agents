import type {
	JSONObject,
	LanguageModelV4FilePart,
	LanguageModelV4Message,
	LanguageModelV4Prompt,
	LanguageModelV4ToolApprovalResponsePart,
	LanguageModelV4ToolResultOutput,
	LanguageModelV4ToolResultPart,
	SharedV4ProviderOptions,
	SharedV4Warning,
} from "@ai-sdk/provider";
import { convertToBase64 } from "@ai-sdk/provider-utils";
import { outputText } from "#shared/transcript.ts";
import type {
	AntigravityToolAnswer,
	AntigravityToolContent,
} from "./host/protocol.ts";
import type { AntigravityConvertFile } from "./options.ts";

export { defaultTranscript } from "#shared/transcript.ts";

/** The key of this provider's options and metadata. */
export const METADATA_KEY = "antigravity";

/** A content block of an ACP prompt. */
export type AntigravityContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string; uri?: string }
	| { type: "audio"; data: string; mimeType: string }
	| {
			type: "resource";
			resource:
				| { uri: string; mimeType?: string; text: string }
				| { uri: string; mimeType?: string; blob: string };
	  }
	| { type: "resource_link"; uri: string; name: string; mimeType?: string };

/** What this provider puts in the metadata of what it streams. */
export interface AntigravityPartMetadata {
	/** The ACP session (Antigravity conversation) it was made in. */
	sessionId: string;
	/** The turn and step the part was made in: `<turn>#<step>`. */
	cursor?: string;
	/** The last message id the session streamed, which it can fork after. */
	messageId?: string;
	/** Set when the step ended its turn: the session can fork after it. */
	turnEnd?: boolean;
	/** The message id of the turn before, to fork from to redo this turn. */
	base?: string;
	/** The agent the session runs, if not the barebones one without tools. */
	profile?: string;
	[key: string]: unknown;
}

/** Where in a session the conversation was left. */
export interface Cursor {
	/** The index of the message it was found in. */
	index: number;
	sessionId: string;
	cursor: string;
	/** The turn of the session it was left in. */
	turn: string;
	messageId?: string;
	turnEnd: boolean;
	base?: string;
	profile?: string;
}

const metadataOf = (options: SharedV4ProviderOptions | undefined) => {
	const value = options?.[METADATA_KEY] as JSONObject | undefined;
	return typeof value?.sessionId === "string" ? value : undefined;
};

const turnOf = (cursor: string) => cursor.split("#")[0];

/**
 * The last place the conversation was left in a session: the last part of
 * the last assistant message this provider made that names one.
 */
export function findCursor(prompt: LanguageModelV4Prompt): Cursor | undefined {
	for (let index = prompt.length - 1; index >= 0; index--) {
		const message = prompt[index];
		if (message.role !== "assistant") continue;
		for (let i = message.content.length - 1; i >= 0; i--) {
			const metadata = metadataOf(message.content[i].providerOptions);
			if (!metadata || typeof metadata.cursor !== "string") continue;
			const str = (key: string) =>
				typeof metadata[key] === "string"
					? (metadata[key] as string)
					: undefined;
			return {
				index,
				sessionId: metadata.sessionId as string,
				cursor: metadata.cursor,
				turn: turnOf(metadata.cursor),
				messageId: str("messageId"),
				turnEnd: metadata.turnEnd === true,
				base: str("base"),
				profile: str("profile"),
			};
		}
	}
	return undefined;
}

/**
 * Where the turn a cursor was left in began: its first user message, after
 * the conversation before it.
 */
export function turnStart(prompt: LanguageModelV4Prompt, cursor: Cursor) {
	let first = cursor.index;
	for (let index = cursor.index - 1; index >= 0; index--) {
		const message = prompt[index];
		if (message.role === "user") break;
		if (message.role !== "assistant") continue;
		const own = message.content.some((part) => {
			const metadata = metadataOf(part.providerOptions);
			return (
				metadata?.sessionId === cursor.sessionId &&
				typeof metadata.cursor === "string" &&
				turnOf(metadata.cursor) === cursor.turn
			);
		});
		if (own) first = index;
	}
	while (first > 0 && prompt[first - 1].role !== "assistant") first--;
	while (first < cursor.index && prompt[first].role !== "user") first++;
	return first;
}

/** Whether an assistant message came from this provider. */
const isOwn = (message: LanguageModelV4Message) =>
	message.role === "assistant" &&
	message.content.some((part) => metadataOf(part.providerOptions));

/** What came after the cursor, by what each has to go to. */
export interface Tail {
	results: LanguageModelV4ToolResultPart[];
	approvals: LanguageModelV4ToolApprovalResponsePart[];
	/**
	 * What the user said, in order, with what other models said in between,
	 * which the session never saw.
	 */
	messages: LanguageModelV4Message[];
}

export function getTail(prompt: LanguageModelV4Prompt, from: number): Tail {
	const tail: Tail = { results: [], approvals: [], messages: [] };
	for (const message of prompt.slice(from)) {
		if (message.role === "system") continue;
		if (message.role === "tool") {
			for (const part of message.content)
				if (part.type === "tool-result") tail.results.push(part);
				else tail.approvals.push(part);
			continue;
		}
		if (message.role === "assistant" && isOwn(message)) continue;
		tail.messages.push(message);
	}
	return tail;
}

/** The call's system messages, as one prompt. */
export const getSystem = (prompt: LanguageModelV4Prompt) =>
	prompt
		.flatMap((message) => (message.role === "system" ? [message.content] : []))
		.join("\n\n") || undefined;

const decode = (data: Uint8Array | string) =>
	typeof data === "string"
		? new TextDecoder().decode(
				Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
			)
		: new TextDecoder().decode(data);

/** Media Antigravity reads embedded, as resources. */
const isEmbedded = (mediaType: string) =>
	mediaType === "application/pdf" || mediaType.startsWith("video/");

const fileUri = (part: LanguageModelV4FilePart) =>
	`file:///${encodeURIComponent(part.filename ?? "attachment")}`;

/** A file as Antigravity takes it: content blocks, or a warning why it can't. */
async function convertFile(
	part: LanguageModelV4FilePart,
	convert: AntigravityConvertFile | undefined,
): Promise<AntigravityContentBlock[] | SharedV4Warning> {
	const { data, mediaType } = part;
	if (data.type === "text") return [{ type: "text", text: data.text }];
	if (data.type === "data") {
		const base64 = () => convertToBase64(data.data);
		if (mediaType.startsWith("image"))
			return [
				{
					type: "image",
					data: base64(),
					mimeType:
						mediaType === "image" || mediaType === "image/*"
							? "image/png"
							: mediaType,
				},
			];
		if (mediaType.startsWith("audio/"))
			return [{ type: "audio", data: base64(), mimeType: mediaType }];
		if (isEmbedded(mediaType))
			return [
				{
					type: "resource",
					resource: { uri: fileUri(part), mimeType: mediaType, blob: base64() },
				},
			];
		if (mediaType.startsWith("text/"))
			return [
				{
					type: "resource",
					resource: {
						uri: fileUri(part),
						mimeType: mediaType,
						text: decode(data.data),
					},
				},
			];
	}
	const converted = await convert?.(part);
	if (typeof converted === "string") return [{ type: "text", text: converted }];
	if (converted) return converted;
	return {
		type: "unsupported",
		feature: `${mediaType} files${data.type === "url" ? " by URL" : ""}`,
		details: "Antigravity takes images, audio, video, PDFs and text",
	};
}

/**
 * What the user said, as one prompt, with what other models said between
 * as a transcript, and what had to be left out as warnings.
 */
export async function toBlocks(
	messages: LanguageModelV4Message[],
	options: {
		convertFile?: AntigravityConvertFile;
		warnings: SharedV4Warning[];
		transcript: (messages: LanguageModelV4Prompt) => string | undefined;
	},
): Promise<AntigravityContentBlock[]> {
	const blocks: AntigravityContentBlock[] = [];
	let others: LanguageModelV4Message[] = [];
	const flush = () => {
		const text = others.length ? options.transcript(others) : undefined;
		if (text) blocks.push({ type: "text", text });
		others = [];
	};
	for (const message of messages) {
		if (message.role !== "user") {
			if (message.role !== "system") others.push(message);
			continue;
		}
		flush();
		for (const part of message.content) {
			if (part.type === "text") {
				if (part.text) blocks.push({ type: "text", text: part.text });
				continue;
			}
			const converted = await convertFile(part, options.convertFile);
			if (Array.isArray(converted)) blocks.push(...converted);
			else options.warnings.push(converted);
		}
	}
	flush();
	return blocks;
}

/** A tool result, as the MCP result Antigravity reads. */
export function toToolAnswer(
	output: LanguageModelV4ToolResultOutput,
): AntigravityToolAnswer {
	const isError =
		output.type === "error-text" ||
		output.type === "error-json" ||
		output.type === "execution-denied";
	const content: AntigravityToolContent[] =
		output.type === "content"
			? output.value.flatMap((part): AntigravityToolContent[] => {
					if (part.type === "text") return [{ type: "text", text: part.text }];
					if (part.type !== "file") return [];
					if (part.data.type === "text")
						return [{ type: "text", text: part.data.text }];
					if (part.data.type === "data") {
						if (part.mediaType.startsWith("image"))
							return [
								{
									type: "image",
									data: convertToBase64(part.data.data),
									mimeType: part.mediaType,
								},
							];
						if (part.mediaType.startsWith("audio/"))
							return [
								{
									type: "audio",
									data: convertToBase64(part.data.data),
									mimeType: part.mediaType,
								},
							];
						if (part.mediaType.startsWith("text/"))
							return [{ type: "text", text: decode(part.data.data) }];
					}
					return [
						{
							type: "text",
							text: `[file${part.filename ? `: ${part.filename}` : ""} (${part.mediaType})]`,
						},
					];
				})
			: [{ type: "text", text: outputText(output) }];
	return {
		content: content.length ? content : [{ type: "text", text: "(no output)" }],
		...(isError && { isError }),
	};
}

/**
 * Results of calls the session stopped waiting on, as text for the next
 * message: Antigravity gives up on a call after three minutes.
 */
export const lateResults = (
	results: { toolName: string; output: LanguageModelV4ToolResultOutput }[],
) =>
	[
		"<tool_results>",
		"The tool calls you made that were cancelled while waiting have finished. What they returned:",
		...results.map(
			({ toolName, output }) => `[${toolName} returned: ${outputText(output)}]`,
		),
		"</tool_results>",
	].join("\n\n");
