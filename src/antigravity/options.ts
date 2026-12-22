import type {
	LanguageModelV4FilePart,
	LanguageModelV4Prompt,
} from "@ai-sdk/provider";
import { z } from "zod";
import type { AntigravityHost } from "./host/protocol.ts";
import type { AntigravityContentBlock } from "./prompt.ts";

/**
 * An Antigravity model: a family (`gemini-helium`, `gemini-4-hydrogen`), with
 * the call's `reasoning` as its thinking level, or a family with its level
 * (`gemini-helium-high`), or `default` for the account's.
 */
export type AntigravityModelId =
	"default" | "gemini-helium" | "gemini-4-hydrogen" | (string & {});

const json = <T>() => z.custom<T>((value) => value !== undefined);

/** An MCP server beyond the call's tools. */
export type AntigravityMcpServerConfig =
	| { command: string; args?: string[]; env?: Record<string, string> }
	| { url: string; headers?: Record<string, string> };

/**
 * `providerOptions.antigravity`, per call, over the model's defaults.
 * Instructions, tools and MCP servers changed between turns go on in the
 * same session; the agent itself (`systemPromptPreset`, `builtinTools`) is
 * kept by a session for good, so a change starts a new one, told what came
 * before.
 */
export const AntigravityOptions = z.object({
	/**
	 * Antigravity's own system prompt and default components (rules, skills,
	 * its tools' guidance), which the call's system messages are appended to.
	 * Without it (the default), the agent is barebones: the call's system
	 * messages are the whole of its system prompt.
	 */
	systemPromptPreset: z.enum(["antigravity"]).nullish(),
	/**
	 * Antigravity's own tools: `antigravity` for its default set, or their
	 * names (`read_file`, `run_command`, …). None by default; provider-defined
	 * tools in the call add theirs.
	 */
	builtinTools: z
		.union([z.literal("antigravity"), z.array(z.string())])
		.optional(),
	/**
	 * When it asks before its own tools act: `default` (per its permission
	 * settings), `accept-edits`, `auto` (its reviewer approves what is safe),
	 * or `plan`.
	 */
	mode: z.enum(["default", "accept-edits", "auto", "plan"]).optional(),
	/** Overrides the call's `reasoning`: `low`, `medium`, `high` or `xhigh`. */
	effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
	/** MCP servers beyond the call's tools, by name. */
	mcpServers: json<Record<string, AntigravityMcpServerConfig>>().optional(),
	/** Where it works; the host's home directory if not given. */
	cwd: z.string().optional(),
	/** More directories it may work in, such as a project's other folders. */
	additionalDirectories: z.array(z.string()).optional(),
});
export type AntigravityOptions = z.infer<typeof AntigravityOptions>;

/** A file Antigravity doesn't take as it is, as text or content for it. */
export type AntigravityConvertFile = (
	file: LanguageModelV4FilePart,
) =>
	| string
	| AntigravityContentBlock[]
	| undefined
	| Promise<string | AntigravityContentBlock[] | undefined>;

export interface AntigravityProviderSettings {
	/**
	 * How to reach Antigravity: a host, or a function that makes one on first
	 * use. `@computah/agents/antigravity/local` runs `agy acp` from this
	 * process (Node and Bun). Across a process or thread boundary, pass
	 * `connectAntigravityHost(channel)`.
	 */
	host?: AntigravityHost | (() => AntigravityHost | Promise<AntigravityHost>);
	/** Options for every call, under each model's and each call's own. */
	defaults?: AntigravityOptions;
	/**
	 * How long a session waits, unused, for the next step before it is
	 * closed. It can still be forked from where it was saved after. Default
	 * 10 minutes.
	 */
	sessionTtlMs?: number;
	/**
	 * Files Antigravity doesn't take as they are (anything but images, audio,
	 * video, PDFs and text).
	 */
	convertFile?: AntigravityConvertFile;
	/**
	 * The conversation before a session, for one that can't be resumed, as
	 * text the model reads. Defaults to a plain transcript.
	 */
	transcript?: (messages: LanguageModelV4Prompt) => string | undefined;
}
