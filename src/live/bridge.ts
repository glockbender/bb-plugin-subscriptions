import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  experimental_toolPresentation,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  BRIDGE_INBOUND_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  createBridgeIo,
  createBridgeLineHandler,
  initializeParamsSchema,
  modelListParamsSchema,
  threadBackgroundTaskStopParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadArchiveParamsSchema,
  threadStopParamsSchema,
  threadUnarchiveParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";
import { ZodError } from "zod";
import { helper, shown, type Shown } from "./items.js";
import { MODELS } from "./models.js";
import { accessOf, ACCESS_CHANGED } from "./access.js";
import { openSession, type LiveSession, type SessionMessage, type SessionPlace } from "./session.js";
import checked from "./checked.json" with { type: "json" };

type Thread = {
  place: SessionPlace;
  /** Absent after the session's process died. */
  session?: LiveSession;
  providerThreadId: string;
  /** The number of the message that started a turn Claude has not opened yet. */
  starting?: number;
  /** A line was lost since the last turn. It may have opened the next one. */
  damaged: boolean;
  working: boolean;
  text: string | null;
  tools: Map<string, Shown & { tool: string; input?: Record<string, unknown> }>;
  /** Calls that are not allowed yet, by id, with the tool's name. */
  undecided: Map<string, string>;
  prompts: Map<string, { deny(): void; synced?: () => void }>;
  /** What the helpers at work do, by id. */
  helpers: Map<string, string>;
  /** Whether bb may put a permission prompt to the person. */
  mayAsk: boolean;
  spent: Tokens;
  failure?: string;
  timer?: ReturnType<typeof setTimeout>;
  /** Called at the end of the turn. */
  ended: ((confirmed: boolean) => void)[];
};

const STOP_MS = 10_000;
const REASON_MS = 2_000;

type Tokens = Extract<ThreadDelta, { kind: "usage" }>["total"];
const NOTHING: Tokens = {
  totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
};

/** bb counts what the cache gave and took as a part of the input; the API counts them apart. */
function tokensOf(usage: Extract<SessionMessage, { kind: "usage" }>["usage"]): Tokens {
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const input = usage.input_tokens + read + written;
  return {
    ...NOTHING, totalTokens: input + usage.output_tokens, inputTokens: input, outputTokens: usage.output_tokens,
    cachedInputTokens: read, cacheReadInputTokens: read, cacheWriteInputTokens: written,
  };
}

const sum = (one: Tokens, other: Tokens) =>
  Object.fromEntries(Object.entries(one).map(([name, count]) => [name, count + (other[name as keyof Tokens] ?? 0)])) as Tokens;

const PROFILE = "CLAUDE_CONFIG_DIR";

class BridgeError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Speaks bb's provider protocol and keeps each thread in a live Claude Code session. */
export function createLiveBridge({ dataDir, write }: { dataDir: string; write: (line: string) => void }) {
  const io = createBridgeIo<Record<string, unknown>>({ write });
  const threads = new Map<string, Thread>();
  const opening = new Set<string>();
  const answers = new Map<unknown, (answer: { result?: unknown; error?: unknown }) => void>();
  let requests = 0;
  let closed = false;

  const notify = (method: string, params: object) => io.send({ jsonrpc: "2.0", method, params });
  const emit = (threadId: string, ...deltas: ThreadDelta[]) =>
    notify(THREAD_DELTA_NOTIFICATION_METHOD, { threadId, deltas });

  function closeText(threadId: string, thread: Thread) {
    if (thread.text === null) return;
    emit(threadId, { kind: "item.textClose", key: { providerItemId: thread.text }, channel: "agentMessage" });
    thread.text = null;
  }

  /** A call that was refused without a prompt has no known input. */
  function openTool(threadId: string, thread: Thread, id: string, tool: string, input?: Record<string, unknown>): Shown {
    const open = thread.tools.get(id);
    if (open !== undefined) return open;
    thread.undecided.delete(id);
    const call: Shown = input === undefined
      ? { item: { type: "tool", tool }, presentation: experimental_toolPresentation(tool) }
      : shown(id, tool, input, thread.place.cwd);
    thread.tools.set(id, { ...call, tool, input });
    emit(threadId, { kind: "item.open", key: { providerItemId: id }, ...call });
    return call;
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

  function abandonPrompts(thread: Thread) {
    for (const prompt of thread.prompts.values()) prompt.deny();
  }

  function openTurn(threadId: string, thread: Thread) {
    thread.starting = undefined;
    thread.damaged = false;
    thread.working = true;
    emit(threadId, { kind: "turn.open" });
  }

  function endTurn(threadId: string, thread: Thread, status: "completed" | "failed" | "interrupted", message?: string) {
    if (!thread.working && thread.starting === undefined) return;
    const confirmed = thread.working;
    thread.starting = undefined;
    thread.damaged = false;
    clearTimeout(thread.timer);
    thread.timer = undefined;
    thread.failure = undefined;
    closeText(threadId, thread);
    thread.undecided.clear();
    abandonPrompts(thread);
    for (const id of [...thread.tools.keys()]) closeTool(threadId, thread, id, "interrupted", "");
    thread.working = false;
    emit(threadId, { kind: "turn.boundary", status, ...(message === undefined ? {} : { error: { message } }) });
    for (const ended of thread.ended.splice(0)) ended(confirmed);
  }

  function endHelper(threadId: string, thread: Thread, id: string, as: "completed" | "failed" | "stopped") {
    const about = thread.helpers.get(id);
    if (about === undefined) return;
    thread.helpers.delete(id);
    emit(threadId, { kind: "item.close", key: { providerItemId: `helper:${id}` }, ...helper(id, about, as) });
  }

  function endHelpers(threadId: string, thread: Thread) {
    for (const id of [...thread.helpers.keys()]) endHelper(threadId, thread, id, "stopped");
  }

  function failTurn(threadId: string, thread: Thread) {
    endTurn(threadId, thread, "failed", thread.failure || "Claude could not answer");
  }

  function hear(threadId: string, thread: Thread, message: SessionMessage) {
    switch (message.kind) {
      case "got":
        if (message.file !== undefined) thread.prompts.get(message.file)?.synced?.();
        return;
      case "damaged":
        thread.damaged = true;
        return emit(threadId, { kind: "provider.warning", summary: "A damaged Claude Code event was skipped", details: "Part of this thread may be missing." });
      case "uncertain": {
        const summary = "The message may not have arrived";
        const details = "Check what Claude did before sending it again.";
        if (thread.starting !== message.line) return emit(threadId, { kind: "provider.warning", summary, details });
        return endTurn(threadId, thread, "failed", `${summary}. ${details}`);
      }
      case "taken":
        return emit(threadId, { kind: "input.accepted", clientRequestId: message.id as never });
      case "refused":
        // Into a running turn it did not enter, and that turn goes on.
        if (thread.starting !== message.line) return emit(threadId, { kind: "provider.warning", summary: "The message was not sent", details: message.why });
        return endTurn(threadId, thread, "failed", `The message was not sent: ${message.why}`);
      case "turn":
        if (thread.timer) failTurn(threadId, thread);
        return openTurn(threadId, thread);
      case "text":
        if (thread.text !== message.item) closeText(threadId, thread);
        thread.text = message.item;
        return emit(threadId, {
          kind: "item.textDelta", key: { providerItemId: message.item }, channel: "agentMessage", text: message.text,
        });
      case "tool":
        closeText(threadId, thread);
        if (message.input === undefined) {
          if (!thread.tools.has(message.id)) thread.undecided.set(message.id, message.tool);
          return;
        }
        // The id comes first. A call that is no longer undecided is in bb already, by its permission prompt or its end.
        if (thread.undecided.has(message.id)) openTool(threadId, thread, message.id, message.tool, message.input);
        return;
      case "toolEnd":
        if (thread.undecided.has(message.id)) openTool(threadId, thread, message.id, thread.undecided.get(message.id)!);
        return closeTool(threadId, thread, message.id, message.failed ? "failed" : "completed", message.text);
      case "helper": {
        if (thread.helpers.has(message.id)) return;
        thread.helpers.set(message.id, message.about);
        const { item, presentation } = helper(message.id, message.about, "running");
        return emit(threadId, { kind: "item.open", key: { providerItemId: `helper:${message.id}` }, item, presentation });
      }
      case "helperEnd":
        return endHelper(threadId, thread, message.id, message.reason === "answer" ? "completed" : message.reason === "aborted" ? "stopped" : "failed");
      case "ask":
        return void ask(threadId, thread, message.file);
      case "end":
        if (thread.starting !== undefined && thread.damaged) openTurn(threadId, thread);
        if (!thread.working || thread.timer) return;
        if (message.reason === "aborted") return endTurn(threadId, thread, "interrupted");
        if (message.reason === "answer") return endTurn(threadId, thread, "completed");
        if (thread.failure) return failTurn(threadId, thread);
        abandonPrompts(thread);
        thread.timer = setTimeout(() => failTurn(threadId, thread), REASON_MS);
        return;
      case "idle":
        // Only a turn already seen in bb can have lost its end.
        if (thread.timer || !thread.working) return;
        return endTurn(threadId, thread, "interrupted");
      case "failure":
        if (!thread.working) return;
        thread.failure = message.about.last_assistant_message ?? message.about.error_details ?? message.about.error ?? undefined;
        if (thread.timer) failTurn(threadId, thread);
        return;
      case "usage": {
        const last = tokensOf(message.usage);
        thread.spent = sum(thread.spent, last);
        return emit(threadId, { kind: "usage", total: thread.spent, last, modelContextWindow: null });
      }
    }
  }

  /** Puts a permission prompt of Claude Code to the person in bb. Only an explicit yes allows the call. */
  async function ask(threadId: string, thread: Thread, file: string) {
    const session = thread.session!;
    const prompt = {
      deny: () => answer({ behavior: "deny", message: "The turn ended before the user answered" }),
      synced: undefined as (() => void) | undefined,
    };
    function answer(decision: Parameters<LiveSession["answer"]>[1]) {
      if (thread.prompts.get(file) !== prompt) return;
      thread.prompts.delete(file);
      prompt.synced?.();
      session.answer(file, decision);
    }
    thread.prompts.set(file, prompt);
    if (thread.timer || (!thread.working && thread.starting === undefined)) return prompt.deny();
    const { tool_name: tool, tool_input: input, tool_use_id: id } = session.asked(file);
    // Where an organization manages Claude Code, the input of a call that has to ask never comes with the call itself.
    // Elsewhere it does, so the call is in bb before its prompt.
    let match = id;
    if (id === undefined) {
      // The hook can overtake a call id. The reply through the same pipe as the id cannot.
      const synced = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 2_000);
        prompt.synced = () => { clearTimeout(timer); resolve(true); };
        session.tell({ kind: "sync", file });
      });
      if (thread.prompts.get(file) !== prompt) return;
      const asking = JSON.stringify(input);
      const known = [...thread.tools].filter(([, call]) => call.tool === tool && JSON.stringify(call.input) === asking);
      const candidates = known.length ? known : [...thread.undecided].filter(([, name]) => name === tool);
      if (synced && candidates.length === 1) match = candidates[0]![0];
    }
    const itemId = match ?? file;
    // When several calls fit, show the prompt on its own. Only the result can name the row by id.
    if (match !== undefined) openTool(threadId, thread, itemId, tool, input);
    // A hook of the person can change the input, and the answer is about the input that will run.
    const { item, presentation } = shown(itemId, tool, input, thread.place.cwd);
    if (tool === "AskUserQuestion") return answer(await answerTo(threadId, session, input));
    const subject =
      item.type === "command" ? { kind: "command", itemId, command: item.command, cwd: item.cwd, actions: [{ type: "unknown", command: item.command }], sessionGrant: null }
      : item.type === "fileChange" ? { kind: "file_change", itemId, writeScope: null, sessionGrant: null }
      : { kind: "tool_use", itemId, tool, presentation };
    let allowed = false;
    if (thread.mayAsk) {
      try {
        const answer = await request(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
          threadId, providerThreadId: session.id, turnId: null,
          payload: { kind: "approval", subject, reason: null, availableDecisions: ["allow_once", "deny"] },
        });
        allowed = (answer as { decision?: string } | undefined)?.decision === "allow_once";
      } catch {}
    }
    answer(allowed ? { behavior: "allow" } : { behavior: "deny", message: "The user did not allow this call" });
  }

  async function answerTo(threadId: string, session: LiveSession, input: Record<string, unknown>) {
    const questions = input.questions as { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }[];
    const answer = (await request(BRIDGE_INBOUND_REQUEST_METHODS.interactionRequest, {
      threadId, providerThreadId: session.id, turnId: null,
      payload: {
        kind: "user_question",
        questions: questions.map(({ question, header, multiSelect, options }, index) => ({
          id: `q${index}`, prompt: question, ...(header ? { shortLabel: header } : {}), multiSelect: multiSelect === true,
          options: options.map(({ label, description }, option) => ({ value: `o${option}`, label, ...(description ? { description } : {}) })),
          allowFreeText: true, required: true,
        })),
      },
    }).catch(() => undefined)) as { answers?: Record<string, { selected?: string[]; freeText?: string }> } | undefined;
    if (answer?.answers === undefined) return { behavior: "deny" as const, message: "The user did not answer" };
    const answers = Object.fromEntries(questions.map(({ question, options }, index) => {
      const { selected = [], freeText } = answer.answers![`q${index}`] ?? {};
      const labels = options.filter((_, option) => selected.includes(`o${option}`)).map(({ label }) => label);
      return [question, [...labels, ...(freeText ? [freeText] : [])].join(", ")];
    }));
    return { behavior: "allow" as const, updatedInput: { ...input, answers } };
  }

  function request(method: string, params: object): Promise<unknown> {
    const id = `live-${++requests}`;
    return new Promise((resolve, reject) => {
      answers.set(id, ({ result, error }) => (error === undefined ? resolve(result) : reject(error)));
      io.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Claude Code updates itself, and its plugin interface changes between versions. Said once for each version. */
  function warnOfVersion(threadId: string, version: string) {
    const file = path.join(dataDir, "warned-of");
    if (checked.claudeCode.includes(version) || (existsSync(file) && readFileSync(file, "utf8") === version)) return;
    writeFileSync(file, version);
    emit(threadId, {
      kind: "provider.warning", summary: `Live threads were not checked with Claude Code ${version} yet`,
      details: "If something is missing here, such as a permission prompt, run `npm run test:live` in the folder of the plugin. It uses no subscription.",
    });
  }

  async function open(threadId: string, place: SessionPlace, resume?: string) {
    const old = threads.get(threadId);
    if (opening.has(threadId) || old?.session) throw new Error("This thread already has a session or is opening one.");
    opening.add(threadId);
    try {
      return await connect(threadId, place, resume);
    } finally {
      opening.delete(threadId);
    }
  }

  async function connect(threadId: string, place: SessionPlace, resume?: string) {
    const thread: Thread = threads.get(threadId) ?? { place, providerThreadId: resume ?? "", damaged: false, working: false, text: null, tools: new Map(), undecided: new Map(), prompts: new Map(), helpers: new Map(), mayAsk: false, spent: NOTHING, ended: [] };
    thread.session = await openSession(place, resume, {
      onMessage: (message) => hear(threadId, thread, message),
      onExit: () => {
        thread.session = undefined;
        endHelpers(threadId, thread);
        endTurn(threadId, thread, "failed", "The Claude Code session stopped. The next message starts it again.");
      },
    });
    try {
      if (closed) throw new Error("The bridge closed while the session was starting.");
      const providerThreadId = thread.session.id;
      warnOfVersion(threadId, thread.session.version);
      notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, { threadId, providerThreadId });
      thread.place = place;
      thread.providerThreadId = providerThreadId;
      threads.set(threadId, thread);
      return { providerThreadId };
    } catch (error) {
      const session = thread.session;
      thread.session = undefined;
      await session.stop();
      throw error;
    }
  }

  async function release(threadId: string) {
    const thread = threads.get(threadId);
    if (thread?.session === undefined) return;
    const { session } = thread;
    thread.session = undefined;
    clearTimeout(thread.timer);
    abandonPrompts(thread);
    endHelpers(threadId, thread);
    await session.stop();
    // If the stop fails, bb goes on with the thread as it was, and the next message has to find it here to reopen it.
    threads.delete(threadId);
  }

  function threadOf(threadId: string): Thread & { session: LiveSession } {
    const thread = threads.get(threadId);
    if (thread?.session === undefined) throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "The thread has no open session");
    return thread as Thread & { session: LiveSession };
  }

  async function say(
    { threadId, input, clientRequestId, options }: ReturnType<typeof turnStartParamsSchema.parse>,
    wait: boolean,
  ) {
    const current = threads.get(threadId);
    if (current && (options.permissionMode === "full") !== current.place.full) throw new Error(ACCESS_CHANGED);
    if (current && !current.session) await open(threadId, current.place, current.providerThreadId);
    const thread = threadOf(threadId);
    const text = input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    if (options.envVars !== undefined && (options.envVars[PROFILE] ?? "") !== (thread.place.envVars?.[PROFILE] ?? "")) {
      throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "This thread runs on another subscription than the one chosen now, so the message was not sent.");
    }
    thread.mayAsk = options.permissionEscalation === "ask";
    const line = thread.session.tell({ kind: "say", id: clientRequestId, text, wait,
      ...(options.model !== thread.place.model ? { model: options.model } : {}),
      ...(options.reasoningLevel !== thread.place.effort ? { effort: options.reasoningLevel } : {}),
    });
    if (!thread.working) thread.starting ??= line;
    return {};
  }

  /** Ends the turn and leaves its commands working. bb learns of the end before the promise settles. */
  async function interrupt(thread: Thread & { session: LiveSession }) {
    if (!thread.working && thread.starting === undefined) return;
    await new Promise<void>((resolve, reject) => {
      const failed = () => reject(new BridgeError(BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT, "Claude did not stop or could not confirm it"));
      const timer = setTimeout(failed, STOP_MS);
      thread.ended.push(confirmed => {
        clearTimeout(timer);
        if (confirmed) resolve();
        else failed();
      });
      thread.session.tell({ kind: "stop" });
    });
  }

  type Options = ReturnType<typeof threadStartParamsSchema.parse>["options"];
  function placeOf({ cwd, options, disallowedTools }: { cwd: string; options: Options; disallowedTools?: string[] }): SessionPlace {
    // Without the variable Claude Code would take whatever sign-in the machine has. Empty is the default folder.
    if (options.envVars?.[PROFILE] === undefined) {
      throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR, "No subscription was given for this thread, so it was not started.");
    }
    return {
      dataDir, cwd, full: options.permissionMode === "full", model: options.model, effort: options.reasoningLevel,
      instructions: options.instructions, forbidden: disallowedTools, envVars: options.envVars,
    };
  }

  const methods: Record<string, (params: unknown) => unknown> = {
    [BRIDGE_REQUEST_METHODS.initialize]: (raw) => {
      initializeParamsSchema.parse(raw);
      return {
        protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
        capabilities: {
          grammarVersions: [THREAD_DELTA_GRAMMAR_V3, THREAD_DELTA_GRAMMAR_V3],
          approvalEnforcedBy: "provider",
          sessionRestore: true,
          threadArchive: true,
          steerMode: "inject",
          fork: "none",
        },
      };
    },
    [BRIDGE_REQUEST_METHODS.modelList]: (raw) => {
      modelListParamsSchema.parse(raw);
      return { models: MODELS.map((model) => ({ ...model, model: model.id })), selectedOnlyModels: [] };
    },
    [BRIDGE_REQUEST_METHODS.threadStart]: (raw) => {
      const params = threadStartParamsSchema.parse(raw);
      return open(params.threadId, placeOf(params));
    },
    [BRIDGE_REQUEST_METHODS.threadResume]: async (raw) => {
      const params = threadResumeParamsSchema.parse(raw);
      // After an interruption bb resumes a thread whose session this bridge still holds.
      const current = threads.get(params.threadId);
      const place = placeOf(params);
      if (current?.session?.id === params.providerThreadId) {
        if (accessOf(current.place) !== accessOf(place)) throw new Error(ACCESS_CHANGED);
        return { providerThreadId: params.providerThreadId };
      }
      return open(params.threadId, place, params.providerThreadId);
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
      else await release(threadId);
      return {};
    },
    [BRIDGE_REQUEST_METHODS.threadArchive]: async (raw) => {
      await release(threadArchiveParamsSchema.parse(raw).threadId);
      return {};
    },
    // The next message resumes the session, as after any other stop.
    [BRIDGE_REQUEST_METHODS.threadUnarchive]: (raw) => {
      threadUnarchiveParamsSchema.parse(raw);
      return {};
    },
    [BRIDGE_REQUEST_METHODS.threadBackgroundTaskStop]: async (raw) => {
      const { threadId, familyId } = threadBackgroundTaskStopParamsSchema.parse(raw);
      const { session, helpers } = threadOf(threadId);
      const about = helpers.get(familyId);
      if (about === undefined) return {};
      session.tell({ kind: "stopHelper", id: familyId, about });
      for (const end = Date.now() + STOP_MS; helpers.has(familyId); await new Promise((resolve) => setTimeout(resolve, 20))) {
        if (Date.now() > end) throw new BridgeError(BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT, "The helper did not stop");
      }
      return {};
    },
  };

  async function handle({ id, method, params, ...answer }: { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: unknown }) {
    if (method === undefined) {
      answers.get(id)?.(answer);
      answers.delete(id);
      return;
    }
    if (id === undefined) return;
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
      closed = true;
      for (const thread of threads.values()) {
        clearTimeout(thread.timer);
        abandonPrompts(thread);
        thread.session?.leave();
      }
      threads.clear();
    },
  };
}
