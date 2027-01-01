/** The levels of Claude Code's `--effort`. */
export const EFFORTS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
] as const;

const model = (id: string, displayName: string, description: string, isDefault = false) => ({
  id, displayName, description, isDefault,
  supportedReasoningEfforts: EFFORTS.map(({ id, label }) => ({ reasoningEffort: id, description: label })),
  defaultReasoningEffort: "high" as const,
});

export const MODELS = [
  model("claude-opus-5-6", "Opus 5.6", "For complex work", true),
  model("claude-fable-5-2", "Fable 5.2", "The most capable; has a weekly limit of its own"),
  model("claude-sonnet-5-6", "Sonnet 5.6", "For everyday work"),
  model("claude-haiku-5-5", "Haiku 5.5", "The fastest"),
];
