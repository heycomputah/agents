import { createAfmize as createLocalHost } from "@afmize/node";
import { type AfmProvider, createAfm } from "./provider.ts";

export { createLocalHost };

/** AFM in this process, from the OS SDK. */
export const afm: AfmProvider = createAfm({
	host: await createLocalHost(),
});
