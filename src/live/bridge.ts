import {
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  initializeParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { ZodError } from "zod";
import { shown, type Shown } from "./items.js";
import { openSession, type LiveSession, type SessionMessage, type SessionPlace } from "./session.js";

type Thread = {
  place: SessionPlace;
  session?: LiveSession;
  /** Messages that were sent and have not reached Claude yet. */
  sent: number;
  working: boolean;
  text: string | null;
  tools: Map<string, Shown>;
  /** Called at the end of the turn. */
  ended: (() => void)[];
};

const STOP_MS = 10_000;

class BridgeError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Speaks bb's provider protocol and keeps each thread in a live Claude Code session. */
export function createLiveBridge({ dataDir, write }: { dataDir: string; write: (line: string) => void }) {
  const io = createBridgeIo<Record<string, unknown>>({ write });
  const threads = new Map<string, Thread>();

  const notify = (method: string, params: object) => io.send({ jsonrpc: "2.0", method, params });
  const emit = (threadId: string, ...deltas: ThreadDelta[]) =>
    notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas });

  function closeText(threadId: string, thread: Thread) {
    if (thread.text === null) return;
    emit(threadId, { kind: "item.textClose", key: { providerItemId: thread.text }, channel: "agentMessage" });
    thread.text = null;
  }

  function closeTool(threadId: string, thread: Thread, id: string, status: "completed" | "failed" | "interrupted", text: string) {
    const tool = thread.tools.get(id);
    if (tool === undefined) return;
    thread.tools.delete(id);
    const { presentation } = tool;
    const item = tool.item.type === "tool"
      ? { ...tool.item, ...(status === "failed" ? { error: text } : { result: text }) }
      : tool.item.type === "delegation" ? { ...tool.item, summary: text } : tool.item;
    emit(threadId, {
      kind: "item.close", key: { providerItemId: id }, status, item, presentation,
      ...(item.type === "command" ? { aggregatedOutput: text } : { resultText: text }),
    });
  }

  function endTurn(threadId: string, thread: Thread, status: "completed" | "failed" | "interrupted", message?: string) {
    closeText(threadId, thread);
    for (const id of [...thread.tools.keys()]) closeTool(threadId, thread, id, "interrupted", "");
    thread.working = false;
    emit(threadId, { kind: "turn.boundary", status, ...(message === undefined ? {} : { error: { message } }) });
    for (const ended of thread.ended.splice(0)) ended();
  }

  function hear(threadId: string, thread: Thread, message: SessionMessage) {
    switch (message.kind) {
      case "taken":
        thread.sent--;
        return emit(threadId, { kind: "input.accepted", clientRequestId: message.id as never });
      case "turn":
        thread.working = true;
        return emit(threadId, { kind: "turn.open" });
      case "text":
        if (thread.text !== message.item) closeText(threadId, thread);
        thread.text = message.item;
        return emit(threadId, {
          kind: "item.textDelta", key: { providerItemId: message.item }, channel: "agentMessage", text: message.text,
        });
      case "tool": {
        closeText(threadId, thread);
        const tool = shown(message.id, message.tool, message.input, thread.place.cwd);
        thread.tools.set(message.id, tool);
        return emit(threadId, { kind: "item.open", key: { providerItemId: message.id }, ...tool });
      }
      case "toolEnd":
        return closeTool(threadId, thread, message.id, message.failed ? "failed" : "completed", message.text);
      case "end":
        return endTurn(threadId, thread, message.reason === "aborted" ? "interrupted" : "completed");
    }
  }

  async function open(threadId: string, place: SessionPlace, resume?: string) {
    const thread: Thread = { place, sent: 0, working: false, text: null, tools: new Map(), ended: [] };
    thread.session = await openSession(place, resume, {
      onMessage: (message) => hear(threadId, thread, message),
      onExit: () => {},
    });
    threads.set(threadId, thread);
    const providerThreadId = thread.session.id;
    notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, { threadId, providerThreadId });
    if (thread.session.working) hear(threadId, thread, { kind: "turn" });
    return { providerThreadId };
  }

  function threadOf(threadId: string): Thread & { session: LiveSession } {
    const thread = threads.get(threadId);
    if (thread?.session === undefined) throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "The thread has no open session");
    return thread as Thread & { session: LiveSession };
  }

  function say(
    { threadId, input, clientRequestId }: ReturnType<typeof turnStartParamsSchema.parse>,
    wait: boolean,
  ) {
    const thread = threadOf(threadId);
    const text = input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    thread.sent++;
    thread.session.tell({ kind: "say", id: clientRequestId, text, wait });
    return {};
  }

  /** Ends the turn and leaves its commands working. bb learns of the end before the promise settles. */
  async function interrupt(thread: Thread & { session: LiveSession }) {
    if (!thread.working && thread.sent === 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BridgeError(BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT, "Claude did not stop")), STOP_MS);
      thread.ended.push(() => (clearTimeout(timer), resolve()));
      thread.session.tell({ kind: "stop" });
    });
  }

  const placeOf = ({ cwd, options }: { cwd: string; options: { model?: string; envVars?: Record<string, string> } }): SessionPlace =>
    ({ dataDir, cwd, model: options.model, envVars: options.envVars });

  const methods: Record<string, (params: unknown) => unknown> = {
    [BRIDGE_REQUEST_METHODS.initialize]: (raw) => {
      initializeParamsSchema.parse(raw);
      return {
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          approvalEnforcedBy: "provider",
          sessionRestore: true,
          steerMode: "inject",
          fork: "none",
        },
      };
    },
    [BRIDGE_REQUEST_METHODS.threadStart]: (raw) => {
      const params = threadStartParamsSchema.parse(raw);
      return open(params.threadId, placeOf(params));
    },
    [BRIDGE_REQUEST_METHODS.threadResume]: async (raw) => {
      const params = threadResumeParamsSchema.parse(raw);
      // After an interruption bb resumes a thread whose session this bridge still holds.
      if (threads.get(params.threadId)?.session?.id === params.providerThreadId) return { providerThreadId: params.providerThreadId };
      return open(params.threadId, placeOf(params), params.providerThreadId);
    },
    [BRIDGE_REQUEST_METHODS.turnStart]: (raw) => say(turnStartParamsSchema.parse(raw), true),
    [BRIDGE_REQUEST_METHODS.turnSteer]: async (raw) => {
      const params = turnSteerParamsSchema.parse(raw);
      const thread = threadOf(params.threadId);
      if (!thread.working) throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, "Claude is not working");
      if (params.interrupt) await interrupt(thread);
      return say(params, params.interrupt === true);
    },
    [BRIDGE_REQUEST_METHODS.threadStop]: async (raw) => {
      const { threadId, intent } = threadStopParamsSchema.parse(raw);
      const thread = threads.get(threadId);
      if (thread?.session === undefined) return {};
      if (intent === "interrupt") await interrupt(threadOf(threadId));
      else {
        threads.delete(threadId);
        await thread.session.stop();
      }
      return {};
    },
  };

  async function handle({ id, method, params }: { id?: string | number; method?: string; params?: unknown }) {
    if (method === undefined || id === undefined) return;
    try {
      const run = Object.hasOwn(methods, method) ? methods[method]! : undefined;
      if (run === undefined) throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Unknown method ${method}`);
      io.sendResult(id, await run(params));
    } catch (error) {
      const code = error instanceof BridgeError
        ? error.code
        : error instanceof ZodError ? BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS : BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR;
      io.sendError(id, code, error instanceof Error ? error.message : String(error));
    }
  }

  return {
    handleLine: createBridgeLineHandler({ handleParsedMessage: (message) => void handle(message as never) }),
    close() {
      for (const { session } of threads.values()) session?.leave();
      threads.clear();
    },
  };
}
