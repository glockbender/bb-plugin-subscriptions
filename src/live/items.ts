import {
  experimental_fileReadPresentation as fileRead,
  experimental_presentationFileName as fileName,
  experimental_presentationTitle as title,
  experimental_toolPresentation as toolCall,
  experimental_webFetchPresentation as webFetch,
  experimental_webSearchPresentation as webSearch,
  experimental_withTitle as withTitle,
  type DeltaItemShape,
  type DeltaPresentation,
} from "@get-bb/plugin-sdk/provider-bridge";

export type Shown = { item: DeltaItemShape; presentation: DeltaPresentation };

/** How a tool call of Claude Code looks in bb's timeline. */
export function shown(id: string, tool: string, input: Record<string, unknown>, cwd: string): Shown {
  const text = (name: string) => (typeof input[name] === "string" ? (input[name] as string) : "");
  const look = (pending: string, completed: string, glyph: string, subject: string): DeltaPresentation =>
    withTitle({ label: { pending, completed }, icon: { glyph } }, title(subject));
  switch (tool) {
    case "Bash":
      return {
        item: { type: "command", command: text("command"), cwd, ...(text("description") ? { description: text("description") } : {}) },
        presentation: look("Running command", "Ran command", "Terminal", text("command")),
      };
    case "Read":
      return { item: { type: "fileRead", path: text("file_path") }, presentation: fileRead(text("file_path")) };
    case "Edit":
    case "Write": {
      const edit = tool === "Edit";
      return {
        item: {
          type: "fileChange",
          changes: [{
            path: text("file_path"),
            kind: edit ? "update" : "add",
            ...(edit ? { oldText: text("old_string") } : {}),
            newText: text(edit ? "new_string" : "content"),
          }],
        },
        presentation: look(edit ? "Editing file" : "Writing file", edit ? "Edited file" : "Wrote file", "EditFile", fileName(text("file_path"))),
      };
    }
    case "WebFetch":
      return { item: { type: "webFetch", url: text("url"), prompt: text("prompt"), pattern: null }, presentation: webFetch(text("url")) };
    case "WebSearch":
      return { item: { type: "webSearch", queries: [text("query") || "?"] }, presentation: webSearch(text("query")) };
    case "Agent":
      return {
        item: { type: "delegation", childRef: id, label: text("description") || "Subagent", background: input.run_in_background === true },
        presentation: look("Running subagent", "Subagent finished", "UserRound", text("description")),
      };
    default:
      return { item: { type: "tool", tool, args: input }, presentation: toolCall(tool) };
  }
}

/** A helper in bb's list of background tasks, where the person can stop it. */
export function helper(id: string, about: string, taskStatus: "running" | "completed" | "failed" | "stopped") {
  const status = ({ running: "pending", stopped: "interrupted", completed: "completed", failed: "failed" } as const)[taskStatus];
  return {
    item: {
      type: "backgroundTask", familyId: id, taskType: "local_agent", description: about || "Subagent", status, taskStatus, skipTranscript: false,
      ...(taskStatus === "running" ? { stoppable: true as const } : {}),
    } satisfies DeltaItemShape,
    presentation: withTitle({ label: { pending: "Running background agent", completed: "Background agent finished" }, icon: { glyph: "UserRound" } }, title(about || "Subagent")),
    status,
  };
}
