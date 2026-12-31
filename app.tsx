import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp, useComposer, useRealtime, useRpc,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { CHANGED, clientOf, type rpcContract, type State } from "./src/contract";

type Target = { threadId: string | null; projectId: string | null; providerId: string };

/** The composer this control sits in, or null where a subscription means nothing. */
function useTarget(): Target | null {
  const { scope, selection } = useComposer();
  const providerId = selection?.providerId;
  if (providerId === undefined || clientOf(providerId) === null) return null;
  if (scope.kind === "thread") {
    return { threadId: scope.threadId, projectId: scope.projectId, providerId };
  }
  if (scope.kind === "new-thread") {
    return { threadId: null, projectId: scope.projectId, providerId };
  }
  return null;
}

function useSubscriptionState(
  target: Target | null,
  details: boolean,
  initial: State | null = null,
) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State | null>(initial);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const { threadId = null, projectId = null, providerId = null } = target ?? {};
  const load = useCallback(async () => {
    // An answer for another project or thread may arrive after a newer one.
    const call = ++latest.current;
    if (providerId === null) {
      setState(null);
      return;
    }
    try {
      const next = await rpc.call("state", { threadId, projectId, providerId, details });
      if (call !== latest.current) return;
      setState(next);
      setLoaded(true);
      setError(null);
    } catch (failure) {
      if (call === latest.current) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
  }, [rpc, threadId, projectId, providerId, details]);
  useEffect(() => {
    void load();
  }, [load]);
  useRealtime(CHANGED, () => void load());
  return { state, loaded, error, setError, rpc };
}

const quotaText = (left: number | null, resetsAt: string | null) =>
  left === null
    ? "quota unknown"
    : `${left}% left${resetsAt ? `, resets ${new Date(resetsAt).toLocaleString()}` : ""}`;

function SubscriptionDialog({
  target,
  initial,
  onClose,
}: {
  target: Target;
  /** What the opener already shows, so that the dialog does not change its words at once. */
  initial: State | null;
  onClose: () => void;
}) {
  const { state, loaded, error, setError, rpc } = useSubscriptionState(target, true, initial);
  const act = async (run: () => Promise<unknown>) => {
    try {
      await run();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const warning = state?.warning ?? [];
  const { threadId } = target;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{warning.length > 0 ? "The message is waiting" : "Subscription"}</DialogTitle>
          <DialogDescription>
            {warning.length > 0
              ? `${warning.join(". ")}.`
              : state?.locked
                ? "This thread has history on its subscription and stays on it."
                : threadId === null
                  ? "New threads of this project start on the subscription you choose."
                  : "Nothing has run in this thread yet, so you can still change it."}
          </DialogDescription>
        </DialogHeader>
        {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {state?.fatal && <p role="alert" className="text-sm text-destructive">{state.fatal}</p>}
        {!loaded && error === null && (
          <p className="text-sm text-muted-foreground">Reading quotas and folder rules…</p>
        )}
        <ul className="flex flex-col gap-2">
          {(loaded ? state?.subscriptions : [])?.map((subscription) => {
            const chosen = subscription.name === state?.chosen;
            return (
              <li key={subscription.name}>
                <button
                  type="button"
                  aria-pressed={chosen}
                  disabled={state?.locked || !subscription.selectable}
                  className={`w-full rounded-md border p-3 text-left text-sm disabled:opacity-60 ${
                    chosen ? "border-foreground" : "border-border"
                  }`}
                  onClick={() =>
                    void act(() => rpc.call("choose", { ...target, name: subscription.name }))
                  }
                >
                  <span className="font-medium text-foreground">{subscription.name}</span>
                  <span className="text-muted-foreground">
                    {" · "}
                    {quotaText(subscription.left, subscription.resetsAt)}
                  </span>
                  {subscription.purpose && (
                    <span className="block text-muted-foreground">{subscription.purpose}</span>
                  )}
                  {subscription.problems.filter((problem) => !warning.includes(problem)).map((problem) => (
                    <span key={problem} className="block text-destructive">{problem}</span>
                  ))}
                </button>
              </li>
            );
          })}
        </ul>
        {warning.length > 0 && threadId !== null && (
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>Keep waiting</Button>
            <Button onClick={() => void act(() => rpc.call("ignoreWarning", { threadId }))}>
              Continue anyway
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SubscriptionPicker() {
  const target = useTarget();
  const { state, error } = useSubscriptionState(target, false);
  const [open, setOpen] = useState(false);
  if (target === null) return null;
  const left = state?.subscriptions.find(({ name }) => name === state.chosen)?.left;
  const label =
    state?.fatal || error
      ? "Subscriptions unavailable"
      : state === null
        ? "Subscription…"
        : (state.chosen ?? "Choose a subscription");
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Subscription: ${label}`}
        onClick={() => setOpen(true)}
      >
        {label}
        {left != null && ` · ${left}%`}
      </Button>
      {open && <SubscriptionDialog target={target} initial={state} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Opens by itself once for each warning; the row stays for later. */
function WarningBanner() {
  const target = useTarget();
  const { state } = useSubscriptionState(target, false);
  const [open, setOpen] = useState(false);
  const text = state?.warning.join(". ") ?? "";
  useEffect(() => setOpen(text !== ""), [text]);
  if (target === null || target.threadId === null) return null;
  if (text === "") {
    return state?.refusal ? (
      <p role="alert" className="px-3 py-2 text-sm text-destructive">Not started: {state.refusal}</p>
    ) : null;
  }
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
      <span>{text}.</span>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Decide</Button>
      {open && <SubscriptionDialog target={target} initial={state} onClose={() => setOpen(false)} />}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "subscriptions",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "picker", component: SubscriptionPicker }],
    banners: [{ id: "warning", component: WarningBanner }],
  });
});
