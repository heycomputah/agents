import {
	createProviderExecutedToolFactory,
	jsonSchema,
} from "@ai-sdk/provider-utils";

/** The prefix of this provider's tool ids: `antigravity.<Antigravity's name>`. */
export const TOOL_ID_PREFIX = "antigravity.";

/** What a built-in tool returned: its text, or its raw output. */
export type AntigravityToolOutput = unknown;

const anything = <T>() =>
	jsonSchema<T>({ type: "object", additionalProperties: true });

const builtin = <INPUT>(name: string) =>
	createProviderExecutedToolFactory<INPUT, AntigravityToolOutput, object>({
		id: `${TOOL_ID_PREFIX}${name}`,
		inputSchema: anything<INPUT>(),
		outputSchema: jsonSchema({}),
	});

type Args = Record<string, unknown>;

/**
 * Antigravity's own tools, to declare under any key — `tools: { read:
 * antigravity.tools.readFile({}) }`. Declaring one turns it on. They run in
 * Antigravity, through its permission flow: one that has to ask comes with a
 * `tool-approval-request`, unless `mode` lets it act.
 */
export const antigravityTools = {
	readFile: builtin<Args>("read_file"),
	editFile: builtin<Args>("edit_file"),
	writeFile: builtin<Args>("write_file"),
	runCommand: builtin<Args>("run_command"),
	/** Its background tasks, such as long commands. */
	manageTask: builtin<Args>("manage_task"),
	searchWeb: builtin<Args>("search_web"),
	invokeSubagent: builtin<Args>("invoke_subagent"),
	defineSubagent: builtin<Args>("define_subagent"),
	manageSubagents: builtin<Args>("manage_subagents"),
	/** Any other of Antigravity's tools, by its name. */
	builtin: <INPUT = Args>(name: string) => builtin<INPUT>(name)({}),
} as const;
