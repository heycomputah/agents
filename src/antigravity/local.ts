import { createLocalHost } from "./host/local.ts";
import { type AntigravityProvider, createAntigravity } from "./provider.ts";

export * from "./host/local.ts";

/** Antigravity in this process, on the `agy` CLI's sign-in. */
export const antigravity: AntigravityProvider = createAntigravity({
	host: createLocalHost(),
});
