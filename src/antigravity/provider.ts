import {
	type LanguageModelV4,
	NoSuchModelError,
	type ProviderV4,
} from "@ai-sdk/provider";
import type { AntigravityHost, AntigravityStatus } from "./host/protocol.ts";
import { createAntigravityModel } from "./model.ts";
import type {
	AntigravityModelId,
	AntigravityOptions,
	AntigravityProviderSettings,
} from "./options.ts";
import { SessionRegistry } from "./session.ts";
import { antigravityTools } from "./tools.ts";

export interface AntigravityProvider extends ProviderV4 {
	(modelId: AntigravityModelId, defaults?: AntigravityOptions): LanguageModelV4;
	languageModel(
		modelId: AntigravityModelId,
		defaults?: AntigravityOptions,
	): LanguageModelV4;
	/** Antigravity's own tools, to declare in a call's `tools`. */
	tools: typeof antigravityTools;
	/** Whether `agy` is installed and signed in, and the models it offers. */
	status(): Promise<AntigravityStatus>;
	/**
	 * Closes an open session, or all of them. They can still be forked from
	 * where they were saved.
	 */
	close(sessionId?: string): Promise<void>;
}

/**
 * Google Antigravity's agent, through its CLI's Agent Client Protocol server
 * (`agy acp`) on the CLI's own sign-in, as a language model: one step of its
 * agent loop per `doStream`, continued by the next call from where it left.
 * Runs in any host given: `@computah/agents/antigravity/local` runs `agy`
 * from this process (Node and Bun).
 */
export function createAntigravity(
	settings: AntigravityProviderSettings,
): AntigravityProvider {
	let host: Promise<AntigravityHost> | undefined;
	const getHost = () =>
		(host ??= (async () => {
			const chosen = settings.host;
			if (typeof chosen === "function") return chosen();
			if (chosen) return chosen;
			throw new Error(
				"Missing host. Use `createLocalHost()` or `connectAntigravityHost(channel)`.",
			);
		})());
	const registry = new SessionRegistry();

	const languageModel = (
		modelId: AntigravityModelId,
		defaults?: AntigravityOptions,
	) => {
		if (!modelId)
			throw new NoSuchModelError({ modelId, modelType: "languageModel" });
		return createAntigravityModel({
			modelId,
			defaults,
			settings,
			getHost,
			registry,
		});
	};

	const provider = (
		modelId: AntigravityModelId,
		defaults?: AntigravityOptions,
	) => languageModel(modelId, defaults);

	return Object.assign(provider, {
		specificationVersion: "v4" as const,
		languageModel,
		tools: antigravityTools,
		status: async () => (await getHost()).status(),
		close: async (sessionId?: string) => {
			const sessions = sessionId
				? [registry.get(sessionId)].filter((s) => s !== undefined)
				: registry.all();
			await Promise.all(sessions.map((session) => session.close()));
		},
		embeddingModel: (modelId: string) => {
			throw new NoSuchModelError({ modelId, modelType: "embeddingModel" });
		},
		imageModel: (modelId: string) => {
			throw new NoSuchModelError({ modelId, modelType: "imageModel" });
		},
	});
}
