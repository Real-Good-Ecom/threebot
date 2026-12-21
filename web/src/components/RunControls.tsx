import { useEffect, useMemo, useState } from "react";
import { Square } from "lucide-react";
import { forceStopThread, selectThread, useApp, watchThread } from "../store";
import { optionalView } from "./optionalView";
import { RetryableCard } from "./ChatRows";
import { cardState } from "../lib/t3Cards";
import { IconButton, Pill } from "./ui";
import { buildEntries, isActiveRun, type Entry } from "../lib/transcript";
import { requestStatus, secretStatus } from "../lib/runtimeRequests";
import { runtimeBusy, useRuntimeBusy, useRuntimeWork, useWorkCommand, type WorkCommand } from "../lib/runtimeApi";
import { useDoubleEsc } from "../lib/doubleEsc";
import { WorkFeedback } from "./QueuedWork";
import { threadTarget } from "../lib/t3";
import type { Bot, ThreadShell, TurnItem } from "../lib/types";

// Approval, question, secret, and T3 request cards load only when a child or pending thread has one.
const loadCards = () => import("./Cards");
const loadT3Cards = () => import("./T3Cards");
const ApprovalCard = optionalView(() => loadCards().then((module) => module.ApprovalCard));
const QuestionCard = optionalView(() => loadCards().then((module) => module.QuestionCard));
const SecretCard = optionalView(() => loadCards().then((module) => module.SecretCard));
const RequestCard = optionalView(() => loadT3Cards().then((module) => module.RequestCard));

/** Questions and sign-in refreshes stay in the child; everything else is an approval. */
export function asksForApproval(thread: ThreadShell) {
  const kind = thread.pendingRuntimeRequest?.kind;
  return !!kind && kind !== "user_input" && kind !== "auth_refresh";
}

/** Direct children (subagents and delegated threads) waiting on an approval. Side chats have their own sheet. */
export function childrenAwaitingApproval(threads: Record<string, ThreadShell>, parentThreadId: string) {
  return Object.values(threads)
    .filter((t) => t.lineage?.parentThreadId === parentThreadId && t.lineage.sideChat !== true && !t.archivedAt && asksForApproval(t))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** A child's approval, answered from the parent conversation. */
export function ChildApprovals({ bot, threadId }: { bot: Bot; threadId: string }) {
  const threads = useApp((s) => s.threads);
  const children = useMemo(() => childrenAwaitingApproval(threads, threadId), [threads, threadId]);
  if (!children.length) return null;
  return <>{children.map((child) => <ChildApproval key={child.id} bot={bot} child={child} />)}</>;
}

function ChildApproval({ bot, child }: { bot: Bot; child: ThreadShell }) {
  useEffect(() => {
    void loadCards().catch(() => {});
    return watchThread(child.id);
  }, [child.id]);
  const data = useApp((s) => s.threadData[child.id]);
  const approvals = useMemo(() => {
    const items = Object.values(data?.items ?? {}).filter((item: TurnItem) => item.type === "approval_request");
    const requests = data?.requests ?? {};
    return buildEntries(items, { bot, botsByThread: new Map(), tasks: [], requests }).filter(
      (entry): entry is Extract<Entry, { kind: "approval" }> => entry.kind === "approval" && requestStatus(entry.item, entry.request) === "pending",
    );
  }, [data?.items, data?.requests, bot]);
  if (!approvals.length) return null;
  const name = child.title || "Subagent";
  return <div aria-label={`Approval from ${name}`} className="my-1">
    <button onClick={() => selectThread(bot, child.id)} className="px-2.5 pt-1 text-left text-[12.5px] text-muted hover:underline">From {name}</button>
    {approvals.map((entry) => (
      <RetryableCard key={entry.id}>
        {({ key, loading, failed }) => <ApprovalCard key={key} loading={loading} failed={failed} entry={entry} threadId={child.id} />}
      </RetryableCard>
    ))}
  </div>;
}

export function PendingThreadCards({ bot, threadId, requestId }: { bot: Bot; threadId: string; requestId: string }) {
  useEffect(() => {
    void loadCards().catch(() => {});
    void loadT3Cards().catch(() => {});
    return watchThread(threadId);
  }, [threadId]);
  const data = useApp((s) => s.threadData[threadId]);
  const cards = useMemo(() => {
    if (!data?.loaded || data.stale) return [];
    return buildEntries(Object.values(data.items), { bot, botsByThread: new Map(), tasks: [], requests: data.requests, threadId: threadTarget(threadId).threadId }).flatMap((entry) => {
      if (entry.kind === "secret" && entry.item.id === requestId && secretStatus(entry.item) === "pending") {
        return [<RetryableCard key={entry.id}>{({ key, loading, failed }) => <SecretCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>];
      }
      // T3's link, move and feedback cards (and newer requests): the shell names them by their item id.
      if (entry.kind === "card" && entry.item.id === requestId && cardState(entry.item, entry.item.threadId === threadTarget(threadId).threadId).kind === "pending") {
        return [<RetryableCard key={entry.id}>{({ key, loading, failed }) => <RequestCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>];
      }
      if ((entry.kind !== "approval" && entry.kind !== "question") || (entry.request?.id !== requestId && entry.item.requestId !== requestId) || requestStatus(entry.item, entry.request) !== "pending") return [];
      return [
        entry.kind === "approval"
          ? <RetryableCard key={entry.id}>{({ key, loading, failed }) => <ApprovalCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>
          : <RetryableCard key={entry.id}>{({ key, loading, failed }) => <QuestionCard key={key} loading={loading} failed={failed} entry={entry} threadId={threadId} />}</RetryableCard>,
      ];
    });
  }, [bot, data, requestId, threadId]);
  if (cards.length) return <div className="min-w-0 px-2 pb-1 [overflow-wrap:anywhere]">{cards}</div>;
  return <p className="px-3 pb-3 text-[13px] text-muted">{data?.loaded && !data.stale ? "Open the thread for this request." : "Loading request…"}</p>;
}

/** The latest Stop the agent didn't confirm, while its run is still going. */
export function unresponsiveStop(items: TurnItem[], runs: Record<string, { status: string } | undefined>) {
  const stop = items
    .filter((item) => item.type === "run_interrupt_request" && typeof item.unresponsiveAt === "string" && item.runId)
    .sort((a, b) => b.ordinal - a.ordinal)[0];
  return stop && isActiveRun(runs[stop.runId!] as never) ? { runId: stop.runId! } : null;
}

export function ForceStop({ threadId, items, readOnly }: { threadId: string; items: TurnItem[]; readOnly: boolean }) {
  const supported = useApp((s) => s.runtimeFeatures.threadForceStop) && !threadTarget(threadId).environmentId;
  const runs = useApp((s) => s.threadData[threadId]?.runs);
  const stop = useMemo(() => unresponsiveStop(items, runs ?? {}), [items, runs]);
  const [state, setState] = useState<"idle" | "sending" | "error">("idle");
  const [error, setError] = useState("");
  useEffect(() => { setState("idle"); setError(""); }, [stop?.runId]);
  if (!stop || readOnly) return null;
  const send = async () => {
    if (state === "sending") return;
    setState("sending"); setError("");
    try { await forceStopThread(threadId, stop.runId); setState("idle"); }
    catch (cause) { setState("error"); setError(cause instanceof Error ? cause.message : "Couldn't force stop the agent"); }
  };
  return <div role="status" className="my-2 flex flex-wrap items-center gap-2 rounded-[14px] bg-card px-3.5 py-2.5 text-[13px]">
    <span className="min-w-0 flex-1">{supported ? "The agent isn’t responding to Stop." : "The agent isn’t responding to Stop. Force stop it from T3 Code."}</span>
    {supported && <Pill variant="soft" disabled={state === "sending"} onClick={() => void send()}>{state === "sending" ? "Stopping…" : "Force stop"}</Pill>}
    {error && <p role="alert" className="w-full break-words text-[12px] text-danger">{error}</p>}
  </div>;
}

/** Both the Stop button and double-Esc dispatch this exact command and share its errors. */
export function stopThreadCommand(threadId: string): WorkCommand {
  return { type: "thread.stop", threadId, stopDelegatedTasks: true };
}

function shellBusy(shell?: ThreadShell) {
  const status = shell?.activityRunStatus ?? shell?.status;
  return !!shell?.activeRunId || !!shell?.pendingRuntimeRequest || ["preparing", "starting", "running", "waiting"].includes(status ?? "");
}

export function useThreadRunning(threadId: string | null, working: boolean) {
  const busy = useRuntimeBusy(threadId);
  const shellRunning = useApp((s) => !!threadId && shellBusy(s.threads[threadId]));
  return working || busy || shellRunning;
}

/** The composer's Stop button, its error feedback, and Esc twice, all through one command. */
export function StopAllButton({ threadId, working }: { threadId: string; working: boolean }) {
  const state = useRuntimeWork(threadId);
  const shell = useApp((s) => s.threads[threadId]);
  const running = working || shellBusy(shell) || runtimeBusy(state);
  const action = useWorkCommand(`${threadId}:${shell?.activeRunId}:${shell?.pendingRuntimeRequest?.id}:${state.runs.filter((run) => ["preparing", "running", "starting", "waiting"].includes(run.status)).map((run) => `${run.id}:${run.status}`).join(",")}:${state.background}`);
  const stop = () => { if (!action.disabled) void action.send(stopThreadCommand(threadId)); };
  const armed = useDoubleEsc({ threadId, running, blocked: action.disabled, onStop: stop });
  return <div className="composer-stop relative">
    {armed && <p role="status" aria-live="polite" className="composer-stop-hint">Press Esc again to stop</p>}
    <IconButton disabled={action.disabled} onClick={stop} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title="Stop" aria-label="Stop"><Square size={13} fill="currentColor" /></IconButton>
    {action.state === "error" && <div className="absolute right-0 bottom-full z-20 w-52 rounded-xl bg-elevated p-2 shadow-lg"><WorkFeedback action={action} /></div>}
  </div>;
}
