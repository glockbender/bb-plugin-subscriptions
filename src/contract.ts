import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const target = {
  threadId: z.string().nullable(),
  projectId: z.string().nullable(),
  providerId: z.string(),
};

export const subscriptionViewSchema = z.object({
  name: z.string(),
  purpose: z.string(),
  /** Percent left, the smaller of the five-hour and the weekly limit; null while unknown. */
  left: z.number().nullable(),
  resetsAt: z.string().nullable(),
  /** Why the folder rules or the quota speak against it here. */
  problems: z.array(z.string()),
      /** The settings file limits where it may work. */
      folderRules: z.boolean(),
  /** False when a hard limit refuses it. */
  selectable: z.boolean(),
});

export const stateSchema = z.object({
  /** Why nothing can start at all: the settings file is missing or broken. */
  fatal: z.string().nullable(),
  subscriptions: z.array(subscriptionViewSchema),
  chosen: z.string().nullable(),
  /** The thread has history in the subscription's folder and stays on it. */
  locked: z.boolean(),
  /** A copy of the history can go on with another subscription. Claude only. */
  movable: z.boolean(),
  warning: z.array(z.string()),
  /** Informational only. No consent is requested or stored. */
  loginWarning: z.string().optional(),
  /** The warning belongs to a turn that was refused, not to a message that waits. */
  refused: z.boolean(),
  /** Why the last turn was given no sign-in; the client itself only says "not logged in". */
  refusal: z.string().nullable(),
});
export type State = z.infer<typeof stateSchema>;

/** What can pass text of a chat to someone other than the chosen subscription, in words. */
const outsideSchema = z.object({ open: z.array(z.string()) });

export const rpcContract = defineRpcContract({
  outside: { input: z.object({}).strict(), output: outsideSchema },
  closeOutside: { input: z.object({}).strict(), output: outsideSchema },
  state: {
    // `details` asks for quotas and folder rules, which run other programs.
    input: z.object({ ...target, details: z.boolean() }).strict(),
    output: stateSchema,
  },
  choose: {
    input: z.object({ ...target, name: z.string() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  move: {
    input: z.object({ threadId: z.string(), name: z.string() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  ignoreWarning: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
});

export const CHANGED = "changed";

export const LIVE_CLAUDE = "claude-live";

export const clientOf = (providerId: string): "claude" | "codex" | null =>
  providerId === "claude-code" || providerId === LIVE_CLAUDE ? "claude" : providerId === "codex" ? "codex" : null;
