import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createThreadMeta, createThreadPreviews, latestPreview, previewText, scheduledTaskIdFromMessageId, type TurnItem } from "./thread-meta.mts";

const message = (ordinal: number, type: string, fields?: Partial<TurnItem>): TurnItem => ({ ordinal, type, startedAt: `2026-10-30T10:00:0${ordinal}.000Z`, ...fields });

test("preview text reads as prose and hides reply context and attachment references", () => {
  assert.equal(previewText("<reply-context>\nOld\n</reply-context>\n\n**Ship** the [report](https://x.test) `now`"), "Ship the report now");
  assert.equal(previewText('<reply-context data-origin="%7B%22threadId%22%3A%22t%22%2C%22itemId%22%3A%22i%22%7D">\nOld\n</reply-context>\n\nShip it'), "Ship it");
  assert.equal(previewText("![a.csv](t3-context://1)\n# Title\n- item"), "Title item");
  assert.equal(previewText("Ultrathink: go"), "go");
  assert.equal(previewText("Sent it to <t3-thread://v2/env/thread>."), "Sent it to.");
});

test("the newest recognizable item wins, including attachments, questions and Bot sends", () => {
  const preview = (...items: TurnItem[]) => latestPreview({ turnItems: items }, (id) => id === "peer" ? "Peer" : null);
  assert.deepEqual(preview(message(1, "user_message", { text: "hi" }), message(2, "reasoning", { text: "hidden" })), { kind: "text", role: "user", text: "hi", at: "2026-10-30T10:00:01.000Z" });
  assert.equal(preview(message(1, "assistant_message", { text: "", attachments: [{}] }))!.text, "Attachment");
  assert.equal(preview(message(1, "user_input_request", { questions: [{ question: "Which one?" }] }))!.kind, "question");
  assert.equal(preview(message(1, "dynamic_tool", { status: "completed", toolName: "mcp__t3__t3_thread_send", input: JSON.stringify({ threadId: "peer", message: "Done" }) }))!.text, "Messaged Peer: Done");
  assert.equal(preview(message(1, "dynamic_tool", { status: "failed", toolName: "t3_thread_send", input: "{}" })), null);
  assert.equal(latestPreview({ visibleTurnItems: [{ item: message(1, "assistant_message", { text: "wrapped" }) }] })!.text, "wrapped");
});

test("#555: a send to this same thread never previews as messaging another Bot", () => {
  const self = "mcp:launch:d698d6";
  // Career's chat runs on this gateway: elsewhere, the same id is another machine's thread.
  const names = (id: string, environmentId: string) => id === self && environmentId === "local" ? "Career" : null;
  const send = (input: Record<string, unknown>, extra: Partial<TurnItem> = {}) =>
    message(2, "dynamic_tool", { status: "completed", toolName: "mcp__t3__t3_thread_send", input: JSON.stringify({ message: "Start the search", ...input }), ...extra });
  const earlier = message(1, "assistant_message", { text: "On it" });
  // By the item's own thread, or the thread the preview is for.
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self }, { threadId: self })] }, names)!.text, "On it");
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self })] }, names, self)!.text, "On it");
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "local" })] }, names, self)!.text, "On it");
  // The same id on another machine is another thread, never Career.
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "env-mac" })] }, names, self, "env-gw")!.text, "Messaged another thread: Start the search");
  // Until the gateway knows its own id, that same send may be to itself: never called "another thread".
  const seen: { unsure?: boolean } = {};
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "env-mac" })] }, names, self, null, seen)!.text, "On it");
  assert.equal(seen.unsure, true);
  // This machine by its environment id: the gateway's own, or the remote machine the projection came from.
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "env-gw" })] }, names, self, "env-gw")!.text, "On it");
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "env-mac" })], environmentId: "env-mac" }, names, self, "env-gw")!.text, "On it");
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: self, environmentId: "env-gw" })], environmentId: "env-mac" }, names, self, "env-gw")!.text, "Messaged Career: Start the search", "from a remote thread, the gateway's Career is another Bot");
  // Another Bot's thread still previews as a Bot send.
  assert.equal(latestPreview({ turnItems: [earlier, send({ threadId: "peer" }, { threadId: self })] }, (id) => id === "peer" ? "Peer" : null)!.text, "Messaged Peer: Start the search");
});

test("only the newest run's scheduledTaskId is routine evidence; an older routine message is not", () => {
  const projection = {
    turnItems: [message(3, "assistant_message", { text: "Manual reply" })],
    messages: [
      { id: "routine-message", scheduledTaskId: "task-1" },
      { id: "manual-message", runId: "run-manual" },
    ],
    runs: [
      { id: "run-routine", userMessageId: "routine-message", requestedAt: "2026-10-30T09:00:00.000Z" },
      { id: "run-manual", userMessageId: "manual-message", requestedAt: "2026-10-30T10:00:00.000Z" },
    ],
  };
  assert.equal(latestPreview(projection)!.routine, undefined, "a manual run after the routine is not its result");
  assert.deepEqual(latestPreview(projection)!.routineOrigin, { taskId: "task-1", runId: "run-routine" });
  assert.deepEqual(latestPreview({ ...projection, subagents: [{ status: "running", remoteChild: {} }] })!.remoteWork, { kind: "active" });
  const at = "2026-10-30T11:00:00.000Z";
  assert.equal(latestPreview({ ...projection, subagents: [{ status: "running", updatedAt: at, remoteChild: { stoppedThere: true } }] })!.remoteWork, undefined);
  assert.deepEqual(latestPreview({ ...projection, subagents: [{ status: "completed", completedAt: at, remoteChild: {} }] })!.remoteWork, { kind: "done", at });
  const running = { ...projection, runs: [projection.runs[0]] };
  assert.deepEqual(latestPreview(running)!.routine, { taskId: "task-1", runId: "run-routine" });
  // Without the message rows the preview is still a preview; it just cannot prove a routine.
  assert.equal(latestPreview({ turnItems: projection.turnItems })!.routine, undefined);
});

test("any conversation's preview says whether it holds work delegated to another machine", () => {
  const manual = { turnItems: [message(1, "assistant_message", { text: "Sent it over" })], runs: [{ id: "run", requestedAt: "2026-10-30T10:00:00.000Z" }] };
  assert.equal(latestPreview(manual)!.routineOrigin, undefined);
  assert.equal(latestPreview(manual)!.remoteWork, undefined, "no delegation, nothing to watch");
  assert.deepEqual(latestPreview({ ...manual, subagents: [{ status: "running", remoteChild: {} }] })!.remoteWork, { kind: "active" });
  assert.equal(latestPreview({ ...manual, subagents: [{ status: "running" }] })!.remoteWork, undefined, "a native subagent is not a delegation");
  const at = "2026-10-30T11:00:00.000Z";
  assert.deepEqual(latestPreview({ ...manual, subagents: [{ status: "failed", completedAt: at, remoteChild: {} }] })!.remoteWork, { kind: "done", at });
});

test("#555: previews keep the gateway's last confirmed id through a failed probe, and retry until it has one", async () => {
  const self = "mcp:launch:d698d6";
  let probe: string | null = null;
  let reads = 0;
  const previews = createThreadPreviews({
    nameFor: async () => (id, environmentId) => id === self && environmentId === "local" ? "Career" : null,
    localEnvironmentId: async () => { if (probe === "fail") throw new Error("down"); return probe; },
    projection: async () => {
      reads++;
      return { turnItems: [
        message(1, "assistant_message", { text: "On it" }),
        message(2, "dynamic_tool", { threadId: self, status: "completed", toolName: "t3_thread_send", input: JSON.stringify({ threadId: self, environmentId: "env-gw", message: "Again" }) }),
      ] };
    },
  });
  // The gateway hasn't named itself yet: the send may be to itself, so it is never called "another thread";
  // the item before it stands in, and the preview is recomputed next time.
  assert.equal((await previews({ [self]: "1" }))[self].text, "On it");
  probe = "env-gw";
  assert.equal((await previews({ [self]: "1" }))[self].text, "On it", "recomputed at the same stamp once the gateway named itself");
  assert.equal(reads, 2);
  // A send to a peer that names this gateway by id, before it has named itself: retried until the name is known.
  const peerThread = "mcp:launch:peer";
  let peerProbe: string | null = null;
  const peerPreviews = createThreadPreviews({
    nameFor: async () => (id, environmentId) => id === peerThread && environmentId === "local" ? "Scout" : null,
    localEnvironmentId: async () => peerProbe,
    projection: async () => ({ turnItems: [message(1, "dynamic_tool", { threadId: self, status: "completed", toolName: "t3_thread_send", input: JSON.stringify({ threadId: peerThread, environmentId: "env-gw", message: "Hi" }) })] }),
  });
  assert.equal((await peerPreviews({ [self]: "1" }))[self].text, "Messaged another thread: Hi");
  peerProbe = "env-gw";
  assert.equal((await peerPreviews({ [self]: "1" }))[self].text, "Messaged Scout: Hi", "the same stamp resolves to the peer once the gateway named itself");
  // A later failed probe keeps the id it confirmed.
  probe = "fail";
  assert.equal((await previews({ [self]: "2" }))[self].text, "On it");
  assert.equal((await previews({ [self]: "2" }))[self].text, "On it");
  assert.equal(reads, 3, "a settled preview isn't recomputed");
});

test("previews reload only moved threads and never pass an older stamp off as a fresh notification body", async () => {
  const calls: string[] = [];
  let failing = false;
  const previews = createThreadPreviews({
    nameFor: async () => () => null,
    projection: async (id) => {
      calls.push(id);
      if (failing) throw new Error("offline");
      return { turnItems: [message(calls.length, "assistant_message", { text: `reply ${calls.length}` })] };
    },
  });
  assert.equal((await previews({ a: "1" })).a.text, "reply 1");
  assert.equal((await previews({ a: "1" })).a.text, "reply 1");
  assert.equal(calls.length, 1);
  failing = true;
  assert.equal((await previews({ a: "2" })).a, undefined);
  assert.equal((await previews({ a: "1" })).a.text, "reply 1");
  failing = false;
  assert.equal((await previews({ a: "2" })).a.text, "reply 3");
  await assert.rejects(previews({ "../bad": "1" }), { status: 400 });
  await assert.rejects(previews([]), { status: 400 });
});

test("reactions toggle per emoji, persist, and reject anything but emoji", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "bot-thread-meta-"));
  try {
    const file = path.join(directory, "meta.json");
    const meta = createThreadMeta({ file });
    await meta.toggleReaction({ threadId: "t", itemId: "m", emoji: "🔥" });
    assert.deepEqual((await meta.toggleReaction({ threadId: "t", itemId: "m", emoji: "👍🏽" })).reactions.m, ["🔥", "👍🏽"]);
    assert.deepEqual((await meta.toggleReaction({ threadId: "t", itemId: "m", emoji: "🔥" })).reactions.m, ["👍🏽"]);
    assert.deepEqual((await createThreadMeta({ file }).get("t")).reactions, { m: ["👍🏽"] });
    assert.deepEqual((await meta.toggleReaction({ threadId: "t", itemId: "m", emoji: "👍🏽" })).reactions, {});
    for (const emoji of ["<b>", "hello", "1", "#", ""]) await assert.rejects(meta.toggleReaction({ threadId: "t", itemId: "m", emoji }), { status: 400 });
    assert.ok(JSON.parse(await readFile(file, "utf8")).t);
  } finally { await rm(directory, { recursive: true }); }
});

test("voice calls record a bounded duration", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "bot-thread-meta-"));
  try {
    const meta = createThreadMeta({ file: path.join(directory, "meta.json"), now: () => "2026-10-30T21:46:00.000Z" });
    assert.deepEqual((await meta.addVoiceCall({ threadId: "t", seconds: 35.4 })).voiceCalls, [{ at: "2026-10-30T21:46:00.000Z", seconds: 35 }]);
    await assert.rejects(meta.addVoiceCall({ threadId: "t", seconds: -1 }), { status: 400 });
    await assert.rejects(meta.addVoiceCall({ threadId: "t", seconds: Number.NaN }), { status: 400 });
  } finally { await rm(directory, { recursive: true }); }
});

test("failed voice calls below ten seconds disappear without rewriting stored history", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "bot-short-voice-"));
  try {
    const file = path.join(directory, "meta.json");
    const saved = JSON.stringify({ t: { reactions: {}, voiceCalls: [{ at: "old", seconds: 0 }, { at: "short", seconds: 9 }, { at: "valid", seconds: 10 }] } });
    await writeFile(file, saved);
    assert.deepEqual((await createThreadMeta({ file }).get("t")).voiceCalls, [{ at: "valid", seconds: 10 }]);
    assert.equal(await readFile(file, "utf8"), saved);
  } finally { await rm(directory, { recursive: true }); }
});

test("a preview marks a quiet pass from the full reply, not its flattened text", () => {
  const item = (text: string) => ({ projection: { turnItems: [{ id: "a", type: "assistant_message", text, completedAt: "2026-12-01T00:00:00.000Z" }] } });
  const pass = (text: string) => latestPreview(item(text).projection as Parameters<typeof latestPreview>[0])?.pass === true;
  assert.equal(pass("Nothing new\n(pass)"), true, "(pass) alone on the last line, after a reason without a full stop");
  assert.equal(pass("Nightly checks:\n- lint (pass)"), false);
  assert.equal(pass(`${"Checked everything. ".repeat(20)}(pass)`), true, "a reply longer than the preview");
});

test("a preview carries the card still waiting on the user, asked in this thread", () => {
  const card = (ordinal: number, type: string, fields: Partial<TurnItem>) => message(ordinal, type, { id: `${type}-${ordinal}`, threadId: "thread-1", ...fields });
  const preview = (threadId: string, ...items: TurnItem[]) => latestPreview({ turnItems: [message(9, "assistant_message", { text: "Reply" }), ...items] }, () => null, threadId)?.pendingCard;
  assert.deepEqual(preview("thread-1", card(1, "handoff_request", { handoffStatus: "pending" })), { id: "handoff_request-1", type: "handoff_request" });
  assert.deepEqual(preview("thread-1", card(1, "feedback_request", { feedbackStatus: "pending" }), card(2, "link_request", { linkStatus: "linked" })), { id: "feedback_request-1", type: "feedback_request" });
  assert.deepEqual(preview("thread-1", card(1, "calendar_request", { status: "waiting" })), { id: "calendar_request-1", type: "calendar_request" }, "a newer request still waits");
  assert.equal(preview("thread-1", card(1, "handoff_request", { handoffStatus: "declined" })), undefined);
  assert.equal(preview("thread-2", card(1, "handoff_request", { handoffStatus: "pending" })), undefined, "a fork's inherited card is answered where it was asked");
  assert.equal(preview("thread-1", card(1, "user_input_request", { status: "waiting" })), undefined, "T3's shell already flags its own requests");
});

test("long routine runs whose triggering message fell out of projection.messages still recover routine from userMessageId", () => {
  const colonTask = "scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:nightly-check";
  const webhookNamedTask = "scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:webhook";

  // Direct parser coverage across scheduled, manual, webhook, colon-containing taskIds, and non-routine IDs.
  assert.equal(scheduledTaskIdFromMessageId("scheduled-task-message:task-1:1733800000000:scheduled"), "task-1");
  assert.equal(scheduledTaskIdFromMessageId("scheduled-task-message:task-1:1733800000000:manual"), "task-1");
  assert.equal(scheduledTaskIdFromMessageId("scheduled-task-message:task-1:webhook:delivery:relay:abc-123"), "task-1");
  assert.equal(scheduledTaskIdFromMessageId(`scheduled-task-message:${colonTask}:1733800000000:scheduled`), colonTask);
  assert.equal(scheduledTaskIdFromMessageId(`scheduled-task-message:${colonTask}:1733800000000:manual`), colonTask);
  assert.equal(scheduledTaskIdFromMessageId(`scheduled-task-message:${colonTask}:webhook:delivery:relay:abc-123`), colonTask);
  assert.equal(scheduledTaskIdFromMessageId(`scheduled-task-message:${webhookNamedTask}:1733800000000:scheduled`), webhookNamedTask);
  assert.equal(scheduledTaskIdFromMessageId(`scheduled-task-message:${webhookNamedTask}:webhook:delivery:relay:abc-123`), webhookNamedTask);

  for (const invalid of [
    null,
    undefined,
    "",
    "manual-message",
    "550e8400-e29b-41d4-a716-446655440000",
    "scheduled-task-message:",
    "scheduled-task-message::1733800000000:scheduled",
    "scheduled-task-message:::1733800000000:scheduled",
    "scheduled-task-message:task-1:not-a-ts:scheduled",
    "scheduled-task-message:task-1:1733800000000:other",
    "scheduled-task-message:task-1:webhook:",
    "scheduled-task-message:bad id:1733800000000:scheduled",
  ]) {
    assert.equal(scheduledTaskIdFromMessageId(invalid), null, `expected null for ${JSON.stringify(invalid)}`);
  }

  // Trimmed projection: 100+ item run only keeps newer assistant message/turn items, not the triggering user message.
  const longPass = latestPreview({
    turnItems: [message(90, "assistant_message", { text: "Checked everything. (pass)" })],
    messages: [{ id: "assistant-msg-90", runId: "run-long" }],
    runs: [{ id: "run-long", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:scheduled`, requestedAt: "2026-12-10T01:00:00.000Z" }],
  });
  assert.deepEqual(longPass?.routine, { taskId: colonTask, runId: "run-long" });
  assert.deepEqual(longPass?.routineOrigin, { taskId: colonTask, runId: "run-long" });
  assert.equal(longPass?.pass, true);

  // Webhook run whose triggering message fell out of projection.messages.
  const longWebhook = latestPreview({
    turnItems: [message(95, "assistant_message", { text: "Handled webhook" })],
    messages: [],
    runs: [{ id: "run-hook", userMessageId: `scheduled-task-message:${colonTask}:webhook:delivery:relay:550e8400-e29b-41d4-a716-446655440000`, requestedAt: "2026-12-10T02:00:00.000Z" }],
  });
  assert.deepEqual(longWebhook?.routine, { taskId: colonTask, runId: "run-hook" });

  // Manual follow-up after a trimmed routine run keeps routineOrigin but does not tag the manual run as a routine.
  const manualFollowUp = latestPreview({
    turnItems: [message(100, "assistant_message", { text: "Manual reply" })],
    messages: [{ id: "manual-msg", runId: "run-manual" }],
    runs: [
      { id: "run-origin", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:manual`, requestedAt: "2026-12-10T01:00:00.000Z" },
      { id: "run-manual", userMessageId: "manual-msg", requestedAt: "2026-12-10T03:00:00.000Z" },
    ],
  });
  assert.equal(manualFollowUp?.routine, undefined);
  assert.deepEqual(manualFollowUp?.routineOrigin, { taskId: colonTask, runId: "run-origin" });

  // When the triggering message IS still in projection.messages without scheduledTaskId, trust that over the id shape.
  const untaggedInWindow = latestPreview({
    turnItems: [message(2, "assistant_message", { text: "Reply" })],
    messages: [{ id: `scheduled-task-message:${colonTask}:1733800000000:manual`, runId: "run-untagged" }],
    runs: [{ id: "run-untagged", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:manual`, requestedAt: "2026-12-10T04:00:00.000Z" }],
  });
  assert.equal(untaggedInWindow?.routine, undefined);
});
