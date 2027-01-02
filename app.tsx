import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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
  target: Target,
  details: boolean,
  initial: State | null = null,
) {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<State | null>(initial);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const { threadId, projectId, providerId } = target;
  const load = useCallback(async () => {
    // An answer for another project or thread may arrive after a newer one.
    const call = ++latest.current;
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
  /** The subscription the user picked for a thread with history, not confirmed yet. */
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  if (moveTo !== null && threadId !== null) {
    const goal = state?.subscriptions.find(({ name }) => name === moveTo);
    const move = async () => {
      setMoving(true);
      await act(() => rpc.call("move", { threadId, name: moveTo }));
      setMoving(false);
    };
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Move this thread to {moveTo}?</DialogTitle>
            <DialogDescription>
              The whole conversation, with everything the agent read, goes to the account of{" "}
              {moveTo} and falls under its terms. A copy stays with {state?.chosen}.
              {warning.length > 0 && !state?.refused && " The waiting message goes there too."}
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            The first message there reads the whole history again. Quota of {moveTo}:{" "}
            {quotaText(goal?.left ?? null, goal?.resetsAt ?? null)}.
          </p>
          {goal?.problems.map((problem) => (
            <p key={problem} className="text-sm text-destructive">{problem}</p>
          ))}
          {goal?.folderRules === false && (
            <p className="text-sm text-destructive">
              The settings file has no folder rules for {moveTo}, so nothing checks whether this
              conversation may go there.
            </p>
          )}
          {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={moving}
              onClick={() => {
                setError(null);
                setMoveTo(null);
              }}
            >
              Back
            </Button>
            <Button disabled={moving} onClick={() => void move()}>
              {moving ? "Moving…" : "Move the thread"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{warning.length === 0
              ? "Subscription"
              : state?.refused
                ? "The message was not sent"
                : "The message is waiting"}</DialogTitle>
          <DialogDescription>
            {warning.length > 0
              ? `${warning.join(". ")}.${state?.refused ? " Continue, then send it again." : ""}${
                  state?.movable ? " Or choose another subscription to move the thread there." : ""
                }`
              : state?.locked
                ? state.movable
                  ? "This thread has history on its subscription. Choose another one to move it there."
                  : "This thread has history on its subscription and stays on it."
                : threadId === null
                  ? "New threads of this project start on the subscription you choose."
                  : state?.chosen
                    ? "Nothing has run on it in this thread yet, so you can still change it."
                    : "The plugin does not know this thread. If it has run before, choose the subscription that holds its history."}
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
                  disabled={
                    !subscription.selectable || (state?.locked && (chosen || !state.movable))
                  }
                  className={`w-full rounded-md border p-3 text-left text-sm disabled:opacity-60 ${
                    chosen ? "border-foreground" : "border-border"
                  }`}
                  onClick={() =>
                    state?.locked
                      ? setMoveTo(subscription.name)
                      : void act(() => rpc.call("choose", { ...target, name: subscription.name }))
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
            <Button variant="outline" onClick={onClose}>
              {state?.refused ? "Close" : "Keep waiting"}
            </Button>
            <Button onClick={() => void act(() => rpc.call("ignoreWarning", { threadId }))}>
              Continue anyway
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One instance per thread or project, so that no answer meant for another one is on screen. */
const perTarget = (Control: (props: { target: Target }) => ReactNode) =>
  function ForTarget() {
    const target = useTarget();
    return target && <Control key={Object.values(target).join(" ")} target={target} />;
  };

function SubscriptionPicker({ target }: { target: Target }) {
  const { state, error } = useSubscriptionState(target, false);
  const [open, setOpen] = useState(false);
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
function WarningBanner({ target }: { target: Target }) {
  const { state } = useSubscriptionState(target, false);
  const [open, setOpen] = useState(false);
  const text = state?.warning.join(". ") ?? "";
  useEffect(() => setOpen(text !== ""), [text]);
  if (target.threadId === null) return null;
  if (text === "") {
    return state?.refusal ? (
      <p role="alert" className="px-3 py-2 text-sm text-destructive">Not started: {state.refusal}</p>
    ) : state?.loginWarning ? (
      <p role="alert" className="px-3 py-2 text-sm text-destructive">{state.loginWarning}</p>
    ) : null;
  }
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
      <span>{state?.refused && "Not started: "}{text}.</span>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Decide</Button>
      {open && <SubscriptionDialog target={target} initial={state} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** Stands above every composer, also for agents without a subscription: bb's own services read those chats too. */
function OutsideBanner() {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const latest = useRef(0);
  const ask = useCallback(async (method: "outside" | "closeOutside") => {
    const call = ++latest.current;
    try {
      const answer = await rpc.call(method, {});
      if (call !== latest.current) return;
      setOpen(answer.open);
      setError(null);
    } catch (failure) {
      if (call === latest.current) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [rpc]);
  useEffect(() => {
    void ask("outside");
  }, [ask]);
  useRealtime(CHANGED, () => void ask("outside"));
  if (open.length === 0 && error === null) return null;
  const turnOff = async () => {
    setClosing(true);
    await ask("closeOutside");
    setClosing(false);
  };
  return (
    <div role="alert" className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
      <span>
        {open.length > 0 && `Messages are not sent: text of your chats could leave your subscriptions. In bb, ${open.join("; ")}.`}
        {error !== null && <span className="block text-destructive">{error}</span>}
      </span>
      {open.length > 0 && (
        <Button variant="outline" size="sm" disabled={closing} onClick={() => void turnOff()}>
          {closing ? "Turning off…" : "Turn them off"}
        </Button>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "subscriptions",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "picker", component: perTarget(SubscriptionPicker) }],
    banners: [
      { id: "outside", component: OutsideBanner },
      { id: "warning", component: perTarget(WarningBanner) },
    ],
  });
});
