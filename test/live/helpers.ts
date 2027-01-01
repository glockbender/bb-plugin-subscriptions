import { existsSync, writeFileSync } from "node:fs";
import type { ApiRequest } from "./fake-anthropic.js";
import { until, type liveWorld } from "./world.js";

export type World = Awaited<ReturnType<typeof liveWorld>>;
export const sentences = (request: ApiRequest) => JSON.stringify(request.body.messages);
/** A command that works until the test lets it go, or until the test and its folder are gone: a killed session leaves it running. */
export const waiting = (then = "echo finished") =>
  ({ tool: "Bash", input: { command: `touch started; until [ -f go ] || [ ! -f started ]; do sleep 0.1; done; ${then}`, description: "Wait" } });
/** The command is seen in bb before it runs. */
export const started = (world: World) => until("the command", () => existsSync(world.at("work/started")));
export const go = (world: World) => writeFileSync(world.at("work/go"), "");
