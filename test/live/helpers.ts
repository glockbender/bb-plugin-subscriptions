import { writeFileSync } from "node:fs";
import type { ApiRequest } from "./fake-anthropic.js";
import type { liveWorld } from "./world.js";

export type World = Awaited<ReturnType<typeof liveWorld>>;
export const sentences = (request: ApiRequest) => JSON.stringify(request.body.messages);
/** A command that works until the test lets it go. */
export const waiting = (then = "echo finished") =>
  ({ tool: "Bash", input: { command: `until [ -f go ]; do sleep 0.1; done; ${then}`, description: "Wait" } });
export const go = (world: World) => writeFileSync(world.at("work/go"), "");
