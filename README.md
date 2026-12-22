# Computah Agents

`@computah/agents` makes Claude Code, Codex, Cursor, Google Antigravity, and Apple Foundation Models available as language models for Vercel's AI SDK. Pass them to `streamText`, `generateText`, or `ToolLoopAgent` and use the AI SDK's usual messages, tools, and streaming APIs.

One AI SDK model call maps to one response or tool step. If the backend needs a result from one of your tools, the provider returns the call and picks up where it left off once it receives the result. Your app supplies the instructions and tool definitions, and can opt into the agent's own tools and configuration.

## Usage

```sh
npm install @computah/agents ai@^7 zod@^4
```

| Import                               | Model                          | Host requirements                                                    |
| ------------------------------------ | ------------------------------ | -------------------------------------------------------------------- |
| `@computah/agents/claude/local`      | `claudeCode("sonnet")`         | Node or Bun with Claude Code installed and authenticated             |
| `@computah/agents/codex/local`       | `codex("default")`             | Node or Bun with Codex installed and authenticated                   |
| `@computah/agents/cursor/local`      | `cursor("auto-smart")`         | Node or Bun with `CURSOR_API_KEY` or a saved Cursor SDK login        |
| `@computah/agents/antigravity/local` | `antigravity("gemini-helium")` | Node or Bun with the Antigravity CLI (`agy`) installed and signed in |
| `@computah/agents/afm/local`         | `afm("on-device")`             | Node or Bun on a Mac with Apple Intelligence enabled                 |

The `*/local` modules also export `createLocalHost()` if you need to configure the executable, environment, or credentials.

```ts
import { claudeCode } from "@computah/agents/claude/local";
import { isStepCount, streamText, tool } from "ai";
import { z } from "zod";

const result = streamText({
	model: claudeCode("sonnet"),
	instructions: "Check inventory before answering. Keep the reply short.",
	prompt: "How many pencils are in stock?",
	tools: {
		checkInventory: tool({
			description: "Look up the stock count for a product.",
			inputSchema: z.object({ product: z.string() }),
			execute: async ({ product }) => ({
				inStock: product.toLowerCase() === "pencils" ? 12 : 0,
			}),
		}),
	},
	stopWhen: isStepCount(4),
});

for await (const text of result.textStream) process.stdout.write(text);
```

The example lets the AI SDK run the tool and send its output back. To drive one step at a time, leave `stopWhen` at its one-step default and carry forward `(await result.response).messages` along with any tool results or approval responses your app supplies.

Claude Code, Codex, and Antigravity use your instructions by default. Antigravity's agent is otherwise barebones: it gets no workspace details, so say where it works if its tools need paths. Set `providerOptions.antigravity.systemPromptPreset` to `"antigravity"` to add your instructions to its own prompt instead. Cursor starts with its own prompt and adds your instructions. Accounts with custom system prompts enabled can set `providerOptions.cursor.systemPromptPreset` to `null` to replace it. For agent-specific settings, use `providerOptions.claudeCode`, `providerOptions.codex`, `providerOptions.cursor`, or `providerOptions.antigravity`. Enable built-ins through `builtinTools` or declare individual ones with the provider's `.tools` helpers alongside your own tools.

## Bring your own host

The `/claude`, `/codex`, `/cursor`, `/antigravity`, and `/afm` modules can run in a browser or webview. Each factory takes a `host` implementation or a function that creates one. Use the `connect*Host` and `serve*Host` helpers to send calls and events across a worker, IPC connection, or socket.

```ts
// On the Node or Bun host
import {
	type ClaudeCodeChannel,
	serveClaudeCodeHost,
} from "@computah/agents/claude";
import { createLocalHost } from "@computah/agents/claude/local";

export function serve(channel: ClaudeCodeChannel) {
	return serveClaudeCodeHost(createLocalHost(), channel);
}
```

```ts
// On the caller side
import {
	type ClaudeCodeChannel,
	connectClaudeCodeHost,
	createClaudeCode,
} from "@computah/agents/claude";

export function createModel(channel: ClaudeCodeChannel) {
	return createClaudeCode({ host: connectClaudeCodeHost(channel) })("sonnet");
}
```

Supply the two ends of your transport as channels. Each end implements `post(message)` and `listen(handler)`, which returns an unsubscribe function. Deliver messages in the order they were posted. Codex, Cursor, and Antigravity expose the same pattern with their own channel types.

## How it works

- Each adapter implements the AI SDK's `LanguageModelV4` interface. `doStream` translates backend events into AI SDK stream parts. `doGenerate` collects those same parts into a result.
- Claude Code uses the Claude Agent SDK and exposes your tools through an in-process MCP server. Codex uses `codex app-server` over JSON-RPC and registers your tools as dynamic tools. Cursor uses the Cursor SDK's local agent API and answers its custom-tool requests with your tool results. Antigravity uses the CLI's Agent Client Protocol server (`agy acp`) on its own sign-in, so a Google AI subscription works; its SDK doesn't take one. A hidden custom agent with Antigravity's default components turned off makes your instructions its entire system prompt. Your tools are served to it over a localhost MCP server.
- Antigravity continues an open session when the conversation matches it exactly. Otherwise it forks the saved conversation after the last turn they share (`session/fork`), and if that isn't possible, starts a new one with a transcript. It gives up on a tool call after three minutes, so a result that takes longer is sent with the next message instead. It runs the calls of a parallel batch one at a time, so each reaches you as a separate step.
- When the backend needs a tool result or an approval from the caller, the adapter ends the step at that boundary. It keeps the session available for the next call and uses metadata on the returned message parts to find it again. Preserve that metadata when storing or replaying messages so the adapter can resume the native session when available.
- Apple Foundation Models goes through [afmize](https://github.com/RyanGarber/afmize), a Swift bridge with a C ABI. The adapter sends messages and tool schemas to the client, then translates its streamed text, reasoning, and tool calls back into AI SDK parts.
