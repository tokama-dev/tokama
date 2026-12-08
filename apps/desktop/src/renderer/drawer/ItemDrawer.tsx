// The item drawer on the right of the board: kind, workflow, title and state; the "needs you"
// note with the decision's buttons; the tabs; the actions. It keeps its own copy of the item
// (useItem), so it works next to any list that opens it. The same component draws the item in the
// whole main area (the full view): a page header with ← back and ⤡, the decision as a bar pinned
// at the top while the page scrolls, and wide tabs. Both are one element, so switching keeps
// everything open in it: the tab, the chosen file, a note being written. Engine text (titles,
// questions, the cloud summary, step details, agent output, check output and transcripts) is
// rendered as React text only. While the item runs, the header shows the live activity line (who
// works, the latest action, the time) beside the state line, and every item shows its step track.
import type { CommandErrorCode, Decision, FinishAction, FlagKind, ItemRecord, ItemUsage, Setup } from "@tokama/core";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { BRIDGE_ERROR_CODES, type TokamaBridge } from "../../shared/bridge.js";
import { AgentLabel } from "../agent/AgentLabel.js";
import { agentInfo, itemHasDiff } from "../agent/agent-info.js";
import { type AgentTarget, CODEX_SHELL_WARNING } from "../settings/describe.js";
import { itemElement } from "../list/useFocusFollow.js";
import { CollapseIcon, RepoIcon } from "../ui/icons.js";
import { ExpandButton } from "../ui/ExpandButton.js";
import { LinkedText } from "../ui/LinkedText.js";
import { WorkflowIcon } from "../shell/WorkflowIcon.js";
import { RepoDialog } from "../repos/RepoDialog.js";
import { changesRepo, stepEnvLine, stepStoppedLine } from "./attempt-view.js";
import { followUpAttempts } from "./attempts-view.js";
import { ChecksTab } from "./ChecksTab.js";
import { attemptLine, hasEnded, KIND, launchOf, outcomeLine, PRIVACY, stepAgent, stepPosition, workflowOf, whereLine } from "./describe.js";
import { rowLine, rowMark, timeOf } from "../model.js";
import { cardOffersStop, inTextField } from "./DecisionChoices.js";
import { leftOutQuestions, questionKey, waitingPlan } from "./answer-view.js";
import { After, NeedsYou } from "./DecisionCard.js";
import { type PlanChanges, PlanChangesContext, usePlanChanges } from "./plan-changes.js";
import { QuestionWizard } from "./QuestionWizard.js";
import { answeredCount, approveBlocked, approveNote, changedChoices, dropAnswers, firstOpen, useWizard, wizardQuestions } from "./wizard.js";
import { markPulsed } from "../ui/AnswerButton.js";
import { DiffTab, type DiffState, type DiffTabProps } from "../ui/DiffView.js";
import { OpenInEditor } from "../ui/OpenInEditor.js";
import { useDecisionDiff } from "./useDecisionDiff.js";
import { FlagFilter } from "./FlagFilter.js";
import { ItemDiffTab } from "./ItemDiffTab.js";
import { showsChange, type ItemDiffState } from "./item-diff-view.js";
import { useItemDiff } from "./useItemDiff.js";
import { Finish, FinishButton } from "./Finish.js";
import { ReadsBlock } from "./ReadsBlock.js";
import { ResultCard } from "./ResultCard.js";
import { LogTab } from "./LogTab.js";
import { OutputTab, shownAttempt } from "./OutputTab.js";
import { Reader } from "./Reader.js";
import { StepOutput, useStepOutput } from "./StepOutput.js";
import { StoppedCard } from "./StoppedCard.js";
import { finishState, isDiscarded } from "./finish-view.js";
import { useItem } from "./useItem.js";
import { UsageFact } from "./UsageFact.js";
import { useActivity } from "./useActivity.js";
import { ActivityLine, StepTrack } from "./Progress.js";
import { ROW_SERVERS, serversOf, usedText } from "./log-view.js";
import { attemptTime, stepTimes, trackOf } from "./progress-view.js";
import { useNow } from "../useNow.js";
import { Button, CloseButton } from "../ui/Button.js";
import { ErrorRetry } from "../ui/ErrorRetry.js";
import { markOf, StatusMark } from "../ui/status.js";
import { AgentChip, ToolMark } from "../ui/agent.js";
import { Section } from "../ui/Section.js";
import { Tabs } from "../ui/Tabs.js";
import { Placeholder } from "../ui/EmptyState.js";

const TEXT = {
  commitsByItself: "commits by itself",
  drawer: "Item",
  close: "Close",
  loading: "Loading the item",
  gone: "This item no longer exists.",
  loadFailed: "Could not load the item",
  views: "Views",
  logLive: "Log · live",
  noSteps: "This item has no steps.",
  shellForced: "runs with shell on",
  attempts: "Attempts",
  actions: "Actions",
  stop: "Stop",
  stopQuestion: "Stop this item? The agent is stopped and the item ends. You can't continue it later. Changed files stay in the worktree.",
  stopConfirm: "Stop item",
  stopCancel: "Cancel",
  stale: "The question changed before your answer reached the engine. The drawer shows the item as it is now.",
  invalidChoice: (message: string) => `The engine did not accept that choice: ${message}`,
  alreadyEnded: "The item had already ended. The drawer shows the item as it is now.",
  notConnected: "Not connected to the engine. Try again when it is back.",
  failed: (message: string) => `Could not send it: ${message}`,
  attempt: (attempt: number) => `attempt ${attempt}`,
  output: "Output",
  expand: "Open full view",
  collapse: "Close full view, back to the list with the drawer open (Esc)",
  collapseTip: "Close full view (Esc)",
  workflow: (name: string) => `workflow ${name}`,
} as const;

export type Tab = "Steps" | "Output" | "Diff" | "Checks" | "Log";

/** A decision carries a diff worth showing while its change is loading or lists a changed file. */
const carriesDiff = (diff: DiffState | undefined): boolean => diff !== undefined && (diff.kind !== "loaded" || diff.diff.files.length + diff.diff.moreFiles > 0);

/**
 * The tabs, the same in the drawer and the full view: Diff while a decision carries a diff with
 * changed files, and on an ended item that changed its repo (`change`); Checks only on an item
 * that changes a repo.
 */
export const tabsOf = (item: Pick<ItemRecord, "kind" | "repoIds" | "outcome" | "finish">, diff: DiffState | undefined, change?: ItemDiffState): readonly Tab[] => [
  "Steps",
  "Output",
  ...(carriesDiff(diff) || showsChange(item, change) ? (["Diff"] as const) : []),
  ...(changesRepo(item) ? (["Checks"] as const) : []),
  "Log",
];

export type Notice = { readonly tone: "warn" | "fail"; readonly text: string };

/** What the drawer says when a command fails, by error code. */
export function problem(code: string, message: string): Notice {
  switch (code as CommandErrorCode | (typeof BRIDGE_ERROR_CODES)[keyof typeof BRIDGE_ERROR_CODES]) {
    case "stale_decision":
      return { tone: "warn", text: TEXT.stale };
    case "invalid_choice":
      return { tone: "fail", text: TEXT.invalidChoice(message) };
    case "invalid_state":
      return { tone: "warn", text: TEXT.alreadyEnded };
    case BRIDGE_ERROR_CODES.notConnected:
      return { tone: "fail", text: TEXT.notConnected };
    default:
      return { tone: "fail", text: TEXT.failed(message) };
  }
}

/** Codes after which the drawer's copy of the item is out of date. */
/** The codes that mean the engine refused a finish command; any other code is a failure. */
const FINISH_REFUSALS = new Set(["not_found", "invalid_state", "invalid_request"]);

/** What a finish refusal was about: the item's state and finish record, compared by value. */
const finishSeen = (item: ItemRecord | undefined): string => JSON.stringify([item?.state, item?.finish]);

export const REFRESH_ON =new Set(["stale_decision", "invalid_state", "not_found"]);

export interface ItemDrawerProps {
  readonly bridge: TokamaBridge;
  readonly itemId: string;
  /** Names the item's workflow, agents and connections; undefined until the first load. */
  readonly setup: Setup | undefined;
  readonly onClose: () => void;
  /** Changes each time the engineer asks for the item's diff (Review the diff): the drawer shows its Diff tab. */
  readonly diffAsked?: number | undefined;
  /** Reads the setup again (Finish's Check again). */
  readonly onCheckAgain?: () => Promise<unknown>;
  /** An agent tooltip's "Open in Settings →". */
  readonly onOpenAgent?: (agent: AgentTarget) => void;
  /**
   * What the list asked for this item: its Discard question, or a refusal to show. Each new `seq`
   * asks again.
   */
  readonly request?: { readonly seq: number; readonly discard?: true; readonly notice?: string } | undefined;
  /** ⤢: shows the item in the whole main area. Without it the drawer has no ⤢ buttons. */
  readonly onExpand?: (() => void) | undefined;
  /** "Show full plan": the full view on that step's document. Without it the card has no such link. */
  readonly onRead?: ((stepIndex: number) => void) | undefined;
  /** An Ask answer's "Start work from this…": opens New work with the question and the answer. Without it the card has no such link. */
  readonly onStartFrom?: ((prefill: { readonly repoId?: string; readonly noRepo?: true; readonly text: string }) => void) | undefined;
  /** Set while the item fills the main area instead of the drawer. */
  readonly expanded?: Expanded | undefined;
}

export interface Expanded {
  /** The list the item was opened from, for "← All work". */
  readonly back: string;
  /** The main area has room for a side-by-side diff. */
  readonly wide: boolean;
  /** ⤡, Escape and ← back: the list again, with the drawer on the same item and tab. */
  readonly onCollapse: () => void;
  /** Where ⤡ and Escape lead when that is not the drawer (a view opened from the Needs you page): the button's accessible name says so. */
  readonly collapseLabel?: string | undefined;
  /** Set while one step's document is shown in place of the tabs. */
  readonly reader?: { readonly stepIndex: number } | undefined;
  /** "All of this item": leaves the reader for the tabs. */
  readonly onShowAll: () => void;
  /** Set when "Answer N →" opened the view: the page brings the questions into view. Each ask has a new number. */
  readonly answer?: number | undefined;
}

export function ItemDrawer({ bridge, itemId, setup, onClose, diffAsked, onCheckAgain, onOpenAgent, request, onExpand, onRead, onStartFrom, expanded }: ItemDrawerProps) {
  const { item, usage, error, refresh } = useItem(bridge, itemId);
  const [busy, setBusy] = useState(false);
  // Finish's Check again is off while its query runs, so a second click cannot join the run of the first and show the old answer.
  const [checkingAgain, setCheckingAgain] = useState(false);
  const checkAgain = onCheckAgain === undefined ? undefined : () => {
    setCheckingAgain(true);
    void onCheckAgain().finally(() => setCheckingAgain(false));
  };
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  /** The engine's words for a refused finish command, shown in the Finish block while the item is as it was when it refused. */
  const [refusalAt, setFinishRefusal] = useState<{ readonly text: string; readonly failed: boolean; readonly seen: string } | undefined>(undefined);
  const finishRefusal = refusalAt !== undefined && refusalAt.seen === finishSeen(item) ? refusalAt : undefined;
  const latest = useRef(item);
  latest.current = item;
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [tab, setTab] = useState<Tab>("Steps");
  // The flag the Diff tab is cut to; one at a time, ended by its chip, Escape or another question.
  const [flag, setFlag] = useState<FlagKind | undefined>(undefined);
  // Discard… from the Finish button in the full view's header: each ask opens the question below the card.
  const [discardAsks, setDiscardAsks] = useState(0);
  const drawer = useRef<HTMLElement>(null);
  const opener = useRef<Element | null>(null);
  const stopLink = useRef<HTMLButtonElement>(null);
  const refocusStop = useRef(false);
  const titleId = useId();
  // The item shown now, so a command reply for an item shown before is dropped.
  const currentId = useRef(itemId);
  currentId.current = itemId;

  // Focus moves into the drawer when it opens or shows another item; the opener is what had it
  // before, unless that was inside the drawer already.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!drawer.current?.contains(active)) opener.current = active;
    drawer.current?.focus();
    setNotice(undefined);
    setFinishRefusal(undefined);
    setConfirmingStop(false);
    setBusy(false);
    setTab("Steps");
    setFlag(undefined);
    setDiscardAsks(0);
    setLogOf(undefined);
    setNotesOf(undefined);
    setChecksOf(undefined);
  }, [itemId]);
  // Opening the drawer on an item with a pull request reads its state from the code host again; a change
  // comes back as an item update. Nothing is shown for a read that found nothing. An item whose pull
  // request is opened while the drawer is open was just read, so it is not asked again.
  const prAsked = useRef<string | undefined>(undefined);
  const prShown = item?.id === itemId && item.finish?.pullRequest !== undefined;
  const itemLoaded = item?.id === itemId;
  useEffect(() => {
    if (!itemLoaded || prAsked.current === itemId) return;
    prAsked.current = itemId;
    if (prShown) void bridge.command({ type: "refresh_pr_state", itemId }).catch(() => undefined);
  }, [bridge, itemId, itemLoaded, prShown]);
  // Focus follows the item into the full view and back into the drawer when the button that
  // switched it went away; focus elsewhere (the rail button that changed the page) stays.
  const full = expanded !== undefined;
  useLayoutEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) drawer.current?.focus();
  }, [full]);
  // In the full view the decision is a bar pinned at the top; an open section's line sticks, and a line scrolled to
  // stops, just under it: its height is `--sec-top` for the page.
  useLayoutEffect(() => {
    const page = drawer.current;
    if (page === null) return;
    const bar = full ? page.querySelector<HTMLElement>(".ex-decision") : null;
    if (bar === null) {
      page.style.removeProperty("--sec-top");
      return;
    }
    // The bar's real height, fractions included: a rounded one leaves a gap under it, or a line behind it, of up to a pixel.
    const measure = () => page.style.setProperty("--sec-top", `${bar.getBoundingClientRect().height}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watcher = new ResizeObserver(measure);
    watcher.observe(bar);
    return () => watcher.disconnect();
  });
  // Discard… from the list: each new request asks again, as the header's button does. One counter, so a request that ends asks nothing.
  useEffect(() => {
    if (request?.discard === true) setDiscardAsks((count) => count + 1);
  }, [request?.seq, request?.discard]);
  // A refusal of a command the list sent for this item, in the engine's words.
  useEffect(() => {
    if (request?.notice !== undefined) setNotice({ tone: "warn", text: request.notice });
  }, [request?.seq, request?.notice]);
  // On close, focus goes back to the opener, if it is still on the screen; if the item moved to
  // another group or column meanwhile, to the item's current row or card. Focus that already sits
  // on another control (the rail button that hid the drawer) stays there.
  useEffect(
    () => () => {
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      const target = opener.current;
      // The page itself is no opener: a list that was replaced by the full view left the focus there.
      if (target instanceof HTMLElement && target !== document.body && target.isConnected) target.focus();
      else itemElement(currentId.current)?.focus();
    },
    [],
  );

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // In the full view, Escape in a field you type in belongs to the field.
      if (expanded !== undefined && inTextField(event.target)) return;
      event.preventDefault();
      if (confirmingStop) cancelStop();
      else if (expanded !== undefined) expanded.onCollapse();
      else onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const cancelStop = () => {
    refocusStop.current = true;
    setConfirmingStop(false);
  };
  // The Stop link is back once the confirmation is gone: a cancel returns focus to it, or to the drawer when a
  // card's own Stop has replaced it.
  useEffect(() => {
    if (confirmingStop || !refocusStop.current) return;
    refocusStop.current = false;
    (stopLink.current ?? drawer.current)?.focus();
  }, [confirmingStop]);
  // A button that had focus can go with an update (a decision answered, the item stopped): focus
  // then stays in the drawer instead of falling back to the page.
  useEffect(() => {
    if (document.activeElement === document.body) drawer.current?.focus();
  }, [item]);

  /** Sends a command; the item itself changes through the engine's `item_updated` event. */
  const send = async (command: Parameters<TokamaBridge["command"]>[0]) => {
    const sentFor = currentId.current;
    setBusy(true);
    setNotice(undefined);
    setFinishRefusal(undefined);
    const reply = await bridge.command(command).catch((cause: unknown) => ({ ok: false as const, error: { code: "bridge_error", message: String(cause) } }));
    // The drawer shows another item now: this reply, its notice and its busy state are not its own.
    if (currentId.current !== sentFor) return reply.ok;
    setBusy(false);
    // The button that sent it can be gone (the Stop confirmation): keep focus in the drawer.
    if (document.activeElement === document.body || document.activeElement === null) drawer.current?.focus();
    if (reply.ok) return true;
    // A refused finish action says why in the engine's own words, in the Finish block where it was asked.
    // Only a command that never reached the engine keeps the drawer's general notice.
    const refusedFinish = command.type === "finish_item" && reply.error.code !== BRIDGE_ERROR_CODES.notConnected && reply.error.code !== "bridge_error";
    if (refusedFinish) setFinishRefusal({ text: reply.error.message, failed: !FINISH_REFUSALS.has(reply.error.code), seen: finishSeen(latest.current) });
    else setNotice(problem(reply.error.code, reply.error.message));
    if (REFRESH_ON.has(reply.error.code)) refresh();
    return false;
  };

  const finishWith = (done: ItemRecord) => (action: FinishAction) => void send({ type: "finish_item", itemId: done.id, action });
  const acceptChanges = (done: ItemRecord) => () => void send({ type: "accept_git_changes", itemId: done.id });
  // Open the folder of a read copy Tokama kept; the engine names the folder, this window never sees a path.
  const openCopy = (repoId: string) => {
    if (item === undefined) return;
    const sentFor = item.id;
    void bridge
      .openReadCopy({ itemId: sentFor, repoId })
      .catch((cause: unknown) => ({ ok: false as const, message: String(cause) }))
      .then((opened) => {
        if (!opened.ok && currentId.current === sentFor) setNotice({ tone: "warn", text: opened.message });
      });
  };
  // "Open in your editor ↗" on a changed file, in the worktree while it is there and in the checkout after a merge.
  const openFile: DiffTabProps["openFile"] = item === undefined ? undefined : (path, variant) => <OpenInEditor bridge={bridge} itemId={item.id} path={path} variant={variant} />;
  const resolve = (decision: Decision, choice: string, note?: string) => {
    if (item === undefined) return;
    // Approve from anywhere (the drawer, the bar) carries the answers kept for this decision; a resolved decision forgets them.
    if (choice === "approve" && note === undefined && approveBlocked(item)) return;
    const sending = approveNote(item, choice, note);
    const kept = questionKey(item);
    void send({ type: "resolve_decision", itemId: item.id, decisionId: decision.id, choice, ...(sending !== undefined && { note: sending }) }).then((ok) => {
      if (ok) dropAnswers(kept);
    });
  };
  const stop = () => {
    setConfirmingStop(false);
    if (item) void send({ type: "stop_item", itemId: item.id });
  };

  // Each new change approval opens on the Diff tab; once it is answered, the tab goes back to Steps.
  const changeAsked = item?.state === "needs_you" && item.decision?.hasDiff === true ? item.decision.id : undefined;
  const openedOn = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (changeAsked !== undefined && openedOn.current !== changeAsked) {
      setTab("Diff");
      setFlag(undefined);
    } else if (changeAsked === undefined && openedOn.current !== undefined) {
      setTab((current) => (current === "Diff" ? "Steps" : current));
      setFlag(undefined);
    }
    openedOn.current = changeAsked;
  }, [changeAsked]);
  // Only a new ask counts: a drawer that opens later does not jump to Diff for an old one.
  const lastAsked = useRef(diffAsked);
  useEffect(() => {
    if (diffAsked !== lastAsked.current) setTab("Diff");
    lastAsked.current = diffAsked;
  }, [diffAsked]);
  const diff = useDecisionDiff(bridge, itemId, item?.state === "needs_you" ? item.decision : undefined);
  const change = useItemDiff(bridge, item);
  // The flag the Diff tab is cut to, when the change still has it. The unfiltered change above stays the one
  // that decides the tabs and how many files there are; the cut is asked for with its own call.
  const activeFlag = flag === undefined ? undefined : item?.change?.flags?.find((candidate) => candidate.kind === flag);
  const cutKind = activeFlag?.kind;
  const flaggedDiff = useDecisionDiff(bridge, itemId, cutKind === undefined || item?.state !== "needs_you" ? undefined : item.decision, cutKind);
  const flaggedChange = useItemDiff(bridge, cutKind === undefined ? undefined : item, cutKind);
  const clearFlag = useCallback(() => setFlag(undefined), []);
  const showFlag = (kind: FlagKind, toggle = false) => {
    // Only a list that shows the picked flag as pressed turns the cut off by picking it again.
    setFlag((current) => (toggle && current === kind ? undefined : kind));
    pickTab("Diff");
    document.getElementById(tabId("Diff"))?.focus();
  };
  // A step you approve shows what its agent wrote, from the latest attempt, for each new question.
  const approval = item?.state === "needs_you" && item.decision?.kind === "plan_approval" ? item.decision : undefined;
  // The full view's decision bar has no room for the output: each new question to approve one,
  // and each entry into the full view with one waiting, shows the Output tab (unless it has changed files to show on Diff).
  // While the reader shows the document the tabs are not on screen: "All of this item" then lands on Output.
  const reading = expanded?.reader !== undefined;
  const outputAsked = full && !reading && approval !== undefined && !carriesDiff(diff) ? approval.id : undefined;
  const outputShownFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (outputAsked !== undefined && outputShownFor.current !== outputAsked) setTab("Output");
    outputShownFor.current = outputAsked;
  }, [outputAsked]);
  // An item that has ended opens on what its agents wrote, once each time it is opened and loaded:
  // the engineer reads the results, not the steps. A change approval is not an ended item and keeps Diff.
  const endedOn = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (item === undefined || item.id !== itemId || endedOn.current === itemId) return;
    endedOn.current = itemId;
    if (hasEnded(item) && item.steps.some((step) => shownAttempt(step) !== undefined)) setTab("Output");
  }, [item, itemId]);
  const output = useStepOutput(bridge, itemId, approval?.stepIndex ?? 0, undefined, approval?.id);
  // A tab the engineer picks scrolls the drawer to its strip: in the 420 px drawer the card above it fills the screen,
  // and the panel would stay below the fold. The full view shows the panel already.
  const [picked, setPicked] = useState<{ readonly tab: Tab; readonly seq: number } | undefined>(undefined);
  const pickTab = (to: Tab) => {
    setTab(to);
    setPicked((last) => ({ tab: to, seq: (last?.seq ?? 0) + 1 }));
  };
  // Only a new pick scrolls, not the drawer turning into the full view. The panel of Checks, Log, Output and Diff
  // loads after the pick and has little height until then, so the strip cannot reach the top yet: the scroll
  // repeats while the panel grows, until the engineer scrolls, clicks or types, or a few seconds pass.
  useEffect(() => {
    if (picked === undefined || full) return;
    const scroll = () => document.getElementById(tabId(picked.tab))?.scrollIntoView?.({ block: "start" });
    scroll();
    const panel = document.getElementById(panelId(picked.tab));
    const drawerEl = drawer.current;
    if (panel === null || drawerEl === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scroll);
    observer.observe(panel);
    const settle = setTimeout(() => observer.disconnect(), 3000);
    const events = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    const stop = () => observer.disconnect();
    for (const name of events) drawerEl.addEventListener(name, stop, { passive: true });
    return () => {
      clearTimeout(settle);
      observer.disconnect();
      for (const name of events) drawerEl.removeEventListener(name, stop);
    };
  }, [picked]);
  const showTab = (to: Tab) => () => {
    pickTab(to);
    document.getElementById(tabId(to))?.focus();
  };
  // A stopped step's "See the notes": the Output tab, scrolled to that step's section.
  const [notesOf, setNotesOf] = useState<{ readonly stepIndex: number; readonly seq: number } | undefined>(undefined);
  // Its "See the log": the Log tab with that step open at its latest attempt, its line focused.
  const [logOf, setLogOf] = useState<{ readonly stepIndex: number; readonly seq: number } | undefined>(undefined);
  const showStopped = (to: "Output" | "Log", stepIndex: number) => {
    if (to === "Output") setNotesOf((last) => ({ stepIndex, seq: (last?.seq ?? 0) + 1 }));
    else setLogOf((last) => ({ stepIndex, seq: (last?.seq ?? 0) + 1 }));
    // The tab's own line scrolls into view, so the strip does not.
    setTab(to);
    document.getElementById(tabId(to))?.focus();
  };
  // A cell of the checks grid: the Checks tab with that step's attempt open.
  const [checksOf, setChecksOf] = useState<{ readonly stepIndex: number; readonly attempt: number; readonly seq: number } | undefined>(undefined);
  const showChecksAt = ({ stepIndex, attempt }: { readonly stepIndex: number; readonly attempt: number }) => {
    setChecksOf((last) => ({ stepIndex, attempt, seq: (last?.seq ?? 0) + 1 }));
    showTab("Checks")();
  };
  // A line of the Log tab that leads to the Diff tab: at its file, or cut to its flag.
  const [diffAt, setDiffAt] = useState<{ readonly path: string; readonly seq: number } | undefined>(undefined);
  const showDiffAt = (path?: string, flagKind?: FlagKind) => {
    if (flagKind !== undefined) return showFlag(flagKind);
    if (path !== undefined) setDiffAt((last) => ({ path, seq: (last?.seq ?? 0) + 1 }));
    showTab("Diff")();
  };
  // The question wizard: the open questions of the waiting decision, one screen each, in place of the bar and the tabs of
  // the full view. It opens by itself when the full view of that item opens (and on "Answer N →"), never later on a new question.
  const waiting = item === undefined ? undefined : waitingPlan(item);
  const asker = item?.decision === undefined ? undefined : item.steps[item.decision.stepIndex];
  const askerName = asker === undefined ? "The agent" : stepAgent(asker, setup?.agents ?? []).name;
  const questions = item === undefined || item.id !== itemId ? [] : wizardQuestions(item, askerName);
  const wizard = useWizard(item === undefined || item.decision === undefined ? undefined : questionKey(item));
  const answeredChoices = changedChoices(questions, wizard.answers);
  const wizardShown = full && wizard.open && questions.length > 0 && expanded?.reader === undefined;
  const nextStep = item?.decision === undefined ? undefined : item.steps[item.decision.stepIndex + 1];
  const toQuestion = () => wizard.show(firstOpen(questions, wizard.answers));
  const wizardFor = useRef<string | undefined>(undefined);
  const hasQuestions = questions.length > 0;
  const loadedHere = item !== undefined && item.id === itemId;
  useEffect(() => {
    if (!full) {
      wizardFor.current = undefined;
      return;
    }
    if (!loadedHere || wizardFor.current === itemId) return;
    // The item is seen once it has loaded in the full view, whatever it shows then: only what is asked at that moment opens
    // the wizard. A question that comes later never opens it over what you read.
    wizardFor.current = itemId;
    // A Builder's doubts at "Commit this change?" never open the wizard by themselves: the flags, the diff and the checks stay in view.
    if (hasQuestions && item?.decision?.hasDiff !== true) toQuestion();
  }, [full, loadedHere, hasQuestions, itemId]);
  useEffect(() => {
    if (wizardShown && item?.decision !== undefined) markPulsed(questionKey(item));
  }, [wizardShown, item]);
  // Later puts the focus back on "Answer N →" of the bar.
  const wasShown = useRef(false);
  useEffect(() => {
    if (wasShown.current && !wizardShown) drawer.current?.querySelector<HTMLElement>(".ex-decision .answer-btn")?.focus();
    wasShown.current = wizardShown;
  }, [wizardShown]);
  // One set of changes for the drawer's plan card, the full view's bar and the choices of its Output tab: collapsing or opening the view never hides a change.
  const planChanges = usePlanChanges(waiting, busy, item?.title, item?.decision?.id, drawer, answeredChoices);
  // In the full view "Change…" on a choice the agent is unsure about opens its question in the wizard, and the row shows what you answered.
  const changes: PlanChanges =
    full && hasQuestions ? { ...planChanges, edit: { ...planChanges.edit, onAsk: (id) => wizard.show(Math.max(questions.findIndex((question) => question.choiceId === id), 0), true), answers: answeredChoices } } : planChanges;
  // A question that waits: the card above the tabs.
  const showNeedsYou = () => document.querySelector(".needs-you")?.scrollIntoView?.({ block: "start" });
  // Whether the Log tab's picked step runs now; until the tab reports it, whether any agent step does.
  const [logLive, setLogLive] = useState<boolean | undefined>(undefined);
  const anyLive = item?.steps.some((step) => step.agentId !== undefined && (step.attempts ?? []).length > 0 && step.attempts?.at(-1)?.result === undefined) === true;
  const stoppedDecision = item?.state === "needs_you" && item.decision?.stopped !== undefined ? { ...item.decision, stopped: item.decision.stopped } : undefined;
  // A failed setup's "Edit the setup command…" opens Edit repo on the item's repo, unless it is a sample repo or the
  // command that failed is not the repo's (a workflow's own setup replaces it, and Edit repo cannot change that).
  // Which link opened it: only "Edit the setup command…" starts with the cursor in the setup command.
  const [editingSetup, setEditingSetup] = useState<"setup" | "checks" | undefined>(undefined);
  const failedSetup = item?.decision?.setupFailed;
  const editableRepo = failedSetup === undefined ? undefined : setup?.repos.find((repo) => repo.id === item?.repoIds[0] && repo.sample !== true && repo.setup === failedSetup.command);
  // "Add checks in Settings › Repos" opens the same dialog on the item's repo; a sample repo has none to edit.
  const checkedRepo = setup?.repos.find((repo) => repo.id === item?.repoIds[0] && repo.sample !== true);
  // "Edit repo" on the "Repo MCP servers not started" point opens the dialog on that repo's MCP switch. A sample repo opens too, so the dialog can be tried; the engine refuses its Save.
  const [editingMcpOf, setEditingMcpOf] = useState<string | undefined>(undefined);
  const mcpRepo = editingMcpOf === undefined ? undefined : setup?.repos.find((repo) => repo.id === editingMcpOf);
  // The card of a question that offers Stop has its own Stop button; the action row's would be a second one.
  const cardHasStop = item?.state === "needs_you" && item.decision !== undefined && cardOffersStop(item.decision);
  const changedFiles = diff?.kind === "loaded" && diff.diff.files.length + diff.diff.moreFiles > 0;

  const workflow = item && workflowOf(item, setup);
  const tabs = item ? tabsOf(item, diff, change) : [];
  const shown = tabs.includes(tab) ? tab : "Steps";
  // An ask belongs to one visit: coming back to Log or Output later does not jump again.
  useEffect(() => {
    if (shown !== "Log") {
      setLogOf(undefined);
      setLogLive(undefined);
    }
    if (shown !== "Diff") setDiffAt(undefined);
    if (shown !== "Output") setNotesOf(undefined);
    if (shown !== "Checks") setChecksOf(undefined);
  }, [shown]);
  // ⤢ on the diff inside the drawer: the full view on the Diff tab.
  const expandTo = onExpand === undefined || full ? undefined : (to: Tab) => () => {
    setTab(to);
    onExpand();
  };
  const decisionInfo = item?.decision === undefined ? undefined : agentInfo(item, item.decision.stepIndex, setup);

  const header = expanded !== undefined ? (
    // Keyed apart, so the button that switched the view goes with its header and focus moves to the view.
    <header key="full" className="ex-header">
      <div className="ex-heading">
        <Button variant="link" className="ex-back" onClick={expanded.onCollapse}>
          ← {expanded.back}
        </Button>
        {item ? (
          <>
            <h1 id={titleId}>{item.title}</h1>
            <LiveActivity bridge={bridge} item={item} setup={setup} onOpenAgent={onOpenAgent} />
            <StepTrack item={item} agents={setup?.agents ?? []} />
            <div className="ex-meta">
              {/* An item that waits for you has its state in the step track once: a second state line would say it again. */}
              {item.state !== "needs_you" && <StateLine item={item} usage={usage} />}
              <span className="ex-meta-part">
                <WorkflowIcon icon={workflow?.icon} color={workflow?.color} />
                {TEXT.workflow(workflow?.name ?? item.workflowId)}
              </span>
              {item.repoIds.length > 0 && (
                <span className="ex-meta-part">
                  <RepoIcon />
                  <span className="mono">{item.repoIds.join(", ")}</span>
                </span>
              )}
            </div>
          </>
        ) : (
          <Missing error={error} onRetry={refresh} />
        )}
      </div>
      {item && <FinishButton item={item} setup={setup} busy={busy} onFinish={finishWith(item)} onAcceptChanges={acceptChanges(item)} onAskDiscard={() => setDiscardAsks((count) => count + 1)} />}
      <Button variant="secondary" className="ex-collapse" aria-label={expanded.collapseLabel ?? TEXT.collapse} title={TEXT.collapseTip} onClick={expanded.onCollapse}>
        <CollapseIcon />
        <kbd>Esc</kbd>
      </Button>
    </header>
  ) : (
    <header key="drawer" className="drawer-header">
      {item ? (
        <div className="drawer-heading">
          <p className="drawer-kind">
            {KIND[item.kind].symbol} {KIND[item.kind].word} · <WorkflowIcon icon={workflow?.icon} color={workflow?.color} />
            {workflow?.name ?? item.workflowId}
            {item.commitByItself === true && ` · ${TEXT.commitsByItself}`} · {PRIVACY[item.privacy]}
          </p>
          <h2 id={titleId}>{item.title}</h2>
          <StateLine item={item} usage={usage} />
          <LiveActivity bridge={bridge} item={item} setup={setup} onOpenAgent={onOpenAgent} />
          <StepTrack item={item} agents={setup?.agents ?? []} />
        </div>
      ) : (
        <div className="drawer-heading">
          <Missing error={error} onRetry={refresh} />
        </div>
      )}
      {item && onExpand !== undefined && (
        <ExpandButton className="drawer-expand" label={TEXT.expand} onClick={onExpand} />
      )}
      <CloseButton className="drawer-close" label={TEXT.close} onClick={onClose} />
    </header>
  );

  return (
    <PlanChangesContext.Provider value={waiting !== undefined ? changes : undefined}>
    <section
      className={full ? "expanded" : "drawer"}
      role={full ? "main" : "complementary"}
      aria-label={item ? undefined : TEXT.drawer}
      aria-labelledby={item ? titleId : undefined}
      tabIndex={-1}
      ref={drawer}
    >
      {header}

      {notice && (
        <p className="drawer-notice" data-tone={notice.tone} role="status">
          <span className="symbol" aria-hidden="true">
            {markOf(notice.tone === "warn" ? "warning" : "failed").symbol}
          </span>
          {notice.text}
        </p>
      )}

      {stoppedDecision !== undefined && item !== undefined && (
        <StoppedCard bridge={bridge} item={item} setup={setup} usage={usage} decision={stoppedDecision} busy={busy} full={full} onChoose={resolve} onShow={showStopped} onShowChecksAt={showChecksAt} />
      )}
      {wizardShown && item?.decision !== undefined && (
        <QuestionWizard
          wizard={wizard}
          questions={questions}
          agent={askerName}
          then={nextStep === undefined ? undefined : { step: nextStep.name, agent: stepAgent(nextStep, setup?.agents ?? []).name }}
          plan={waiting}
          change={item.change}
          mode={item.decision.kind === "agent_question" ? "reply" : item.decision.hasDiff === true ? "doubts" : "plan"}
          busy={busy}
          leftOut={leftOutQuestions(item)}
          onBuild={(note) => resolve(item.decision!, "approve", note)}
          onSendBack={(note) => resolve(item.decision!, "request_changes", note)}
          onReply={(text) => resolve(item.decision!, "reply", text)}
        />
      )}
      {item?.state === "needs_you" && stoppedDecision === undefined && !wizardShown && (
        <NeedsYou
          item={item}
          setup={setup}
          decision={item.decision}
          busy={busy}
          output={full ? undefined : output}
          full={full}
          changedFiles={changedFiles}
          onRead={onRead}
          onShowDiff={showTab("Diff")}
          onShowChecks={item.decision?.setupFailed?.when === "checks" ? showTab("Checks") : undefined}
          onEditSetup={editableRepo === undefined ? undefined : () => setEditingSetup("setup")}
          onShowChecksTab={showTab("Checks")}
          onAddChecks={checkedRepo === undefined ? undefined : () => setEditingSetup("checks")}
          onShowFlag={showFlag}
          selectedFlag={cutKind}
          onChoose={resolve}
          onAnswer={full ? toQuestion : undefined}
          answered={answeredCount(questions, wizard.answers)}
          onReview={full ? () => wizard.show(questions.length) : onExpand}
        />
      )}
      {item !== undefined && !hasEnded(item) && <ReadsBlock item={item} setup={setup} />}
      {item !== undefined && item.state !== "needs_you" && <After item={item} setup={setup} />}

      {item !== undefined && hasEnded(item) && expanded?.reader === undefined && (
        <ResultCard
          key={item.id}
          bridge={bridge}
          item={item}
          setup={setup}
          usage={usage}
          full={full}
          columns={expanded?.wide === true}
          onReadMore={(stepIndex) => showStopped("Output", stepIndex)}
          onRead={(stepIndex) => (onRead === undefined ? showStopped("Output", stepIndex) : onRead(stepIndex))}
          onShowChecks={showTab("Checks")}
          onShowChecksAt={showChecksAt}
          onShowFlag={showFlag}
          onOpenLog={showTab("Log")}
          onAddChecks={checkedRepo === undefined ? undefined : () => setEditingSetup("checks")}
          onEditRepoMcp={setEditingMcpOf}
          onStartFrom={onStartFrom}
          busy={busy}
          onAskFollowUp={(question) => void send({ type: "ask_follow_up", itemId: item.id, question })}
        />
      )}

      {(item?.state === "done" || item?.state === "stopped" || item?.state === "failed") && (
        <Finish
          item={item}
          setup={setup}
          busy={busy}
          refusal={finishRefusal === undefined ? undefined : { text: finishRefusal.text, failed: finishRefusal.failed }}
          askDiscard={discardAsks > 0 ? discardAsks : undefined}
          buttonElsewhere={full}
          onOpenCopy={openCopy}
          editorLink={item.finish?.merged === undefined ? undefined : <OpenInEditor bridge={bridge} itemId={item.id} />}
          {...(checkAgain !== undefined && { onCheckAgain: checkAgain, checkingAgain })}
          onFinish={finishWith(item)}
          onAcceptChanges={acceptChanges(item)}
          onShowFlag={showFlag}
          onShowDiff={showTab("Diff")}
        />
      )}

      {item && !wizardShown && (
        <>
          {expanded?.reader !== undefined ? (
            <Reader bridge={bridge} item={item} setup={setup} stepIndex={expanded.reader.stepIndex} onShowAll={expanded.onShowAll} onOpenAgent={onOpenAgent} />
          ) : (
            <>
              <Tabs className="drawer-tabs" tabs={tabs} selected={shown} onSelect={pickTab} label={TEXT.views} idOf={tabId} panelIdOf={panelId} labelOf={(name) => (name === "Log" && (logLive ?? anyLive) ? TEXT.logLive : name)} />
              <div className="drawer-panel" role="tabpanel" id={panelId(shown)} aria-labelledby={tabId(shown)} data-tab={shown}>
                {shown === "Steps" ? (
                  <Steps bridge={bridge} item={item} setup={setup} onOpenAgent={onOpenAgent} unfold={stoppedDecision?.stepIndex} />
                ) : shown === "Output" ? (
                  <OutputTab bridge={bridge} item={item} setup={setup} full={full} onOpenAgent={onOpenAgent} focus={notesOf} />
                ) : shown === "Checks" ? (
                  <ChecksTab bridge={bridge} item={item} setup={setup} full={full} focus={checksOf} />
                ) : shown === "Log" ? (
                  <LogTab
                    bridge={bridge}
                    item={item}
                    setup={setup}
                    full={full}
                    focus={logOf}
                    canShowDiff={tabs.includes("Diff")}
                    onShowDiff={showDiffAt}
                    onShowChecks={showChecksAt}
                    onShowNeedsYou={showNeedsYou}
                    onLive={setLogLive}
                  />
                ) : change !== undefined ? (
                  <>
                    {activeFlag !== undefined && <FlagFilter flag={activeFlag} files={item.change?.files ?? 0} onClear={clearFlag} />}
                    <ItemDiffTab
                      item={item}
                      state={activeFlag !== undefined && flaggedChange !== undefined ? flaggedChange : change}
                      cut={cutKind}
                      focusPath={diffAt?.path}
                      openFile={openFile}
                      baseBranch={setup?.repos.find((repo) => repo.id === item.repoIds[0])?.baseBranch}
                      layout={expanded === undefined ? "drawer" : expanded.wide ? "wide" : "narrow"}
                      onExpand={expandTo?.("Diff")}
                    />
                  </>
                ) : diff !== undefined ? (
                  <>
                    {activeFlag !== undefined && <FlagFilter flag={activeFlag} files={item.change?.files ?? 0} onClear={clearFlag} />}
                  <DiffTab
                    key={`${item.decision?.id}\n${cutKind ?? ""}`}
                    state={activeFlag !== undefined && flaggedDiff !== undefined ? flaggedDiff : diff}
                    flagKind={cutKind}
                    openFile={openFile}
                    baseBranch={setup?.repos.find((repo) => repo.id === item.repoIds[0])?.baseBranch}
                    layout={expanded === undefined ? "drawer" : expanded.wide ? "wide" : "narrow"}
                    onExpand={expandTo?.("Diff")}
                    by={full && decisionInfo !== undefined ? <AgentLabel info={decisionInfo} onOpen={onOpenAgent} /> : undefined}
                  />
                  </>
                ) : null}
              </div>
            </>
          )}
          {confirmingStop ? (
            <ConfirmStop busy={busy} onStop={stop} onCancel={cancelStop} />
          ) : (
            !hasEnded(item) &&
            !cardHasStop && (
              <div className="drawer-actions" role="group" aria-label={TEXT.actions}>
                <Button variant="danger" ref={stopLink} disabled={busy} onClick={() => setConfirmingStop(true)}>
                  {TEXT.stop}
                </Button>
              </div>
            )
          )}
        </>
      )}
      {editingSetup !== undefined && checkedRepo !== undefined && <RepoDialog bridge={bridge} repo={checkedRepo} focusSetup={editingSetup === "setup"} onClose={() => setEditingSetup(undefined)} />}
      {mcpRepo !== undefined && <RepoDialog bridge={bridge} repo={mcpRepo} focusMcp onClose={() => setEditingMcpOf(undefined)} />}
    </section>
    </PlanChangesContext.Provider>
  );
}

/** A discarded item's work is gone: it reads as discarded rather than done. */
const DISCARDED = markOf("discarded");

/**
 * The item's state in words. A running item has no mark: "running · Build, step 2 of 3, attempt 2 of 3 · 33 m 04 s",
 * its time ticking in this line only; the working agent's badge in the activity line is its running mark.
 */
function StateLine({ item, usage }: { readonly item: ItemRecord; readonly usage: ItemUsage | undefined }) {
  const working = item.state === "running";
  const now = useNow(working);
  const mark = isDiscarded(item) ? DISCARDED : rowMark(item);
  const position = working ? rowLine(item, [])?.step : stepPosition(item);
  const outcome = isDiscarded(item) ? undefined : (finishState(item) ?? outcomeLine(item));
  return (
    <div className="drawer-state">
      {working && mark.word === "running" ? (
        <StatusMark status={mark} markless />
      ) : (
        <>
          <span className="mark" data-tone={mark.tone} aria-hidden="true">
            {mark.symbol}
          </span>
          <span data-tone={mark.tone}>{mark.word}</span>
        </>
      )}
      {position && (
        <span className="drawer-position">
          {" · "}
          <Position text={position} />
        </span>
      )}
      {working && <span className="drawer-position drawer-time mono"> · {timeOf(item, now).text}</span>}
      {outcome && <span className="drawer-position mono"> · {outcome}</span>}
      <UsageFact usage={usage} />
    </div>
  );
}

/** "step 2 of 3 · Build": the count is one piece that wraps as a whole, the step's name may wrap. */
function Position({ text }: { readonly text: string }) {
  const count = /^step \d+ of \d+/.exec(text)?.[0];
  return count === undefined ? text : (
    <>
      <span className="nowrap">{count}</span>
      {text.slice(count.length)}
    </>
  );
}

/**
 * The activity line while the item runs a step, ticking every second; nothing otherwise. Its
 * own component, so only this line renders again each second.
 */
function LiveActivity({ bridge, item, setup, onOpenAgent }: { readonly bridge: TokamaBridge; readonly item: ItemRecord; readonly setup: Setup | undefined; readonly onOpenAgent: ItemDrawerProps["onOpenAgent"] }) {
  const at = item.state === "running" ? item.steps.findIndex((step) => step.state === "running") : -1;
  const running = at >= 0;
  const activity = useActivity(bridge, item.id, running);
  const now = useNow(running);
  // Tokama's own step (the checks) has no agent, so no badge: the line starts with ◐.
  const info = running ? agentInfo(item, at, setup) : undefined;
  return running ? <ActivityLine item={item} activity={activity} agents={setup?.agents ?? []} info={info} onOpenAgent={onOpenAgent} now={now} /> : null;
}

function Missing({ error, onRetry }: { readonly error: { code: string; message: string } | undefined; readonly onRetry: () => void }) {
  if (!error) return <Placeholder>{TEXT.loading}</Placeholder>;
  if (error.code === "not_found") return <Placeholder>{TEXT.gone}</Placeholder>;
  return <ErrorRetry title={TEXT.loadFailed} detail={error.message} onRetry={onRetry} />;
}

const tabId = (tab: Tab) => `drawer-tab-${tab.toLowerCase()}`;
const panelId = (tab: Tab) => `drawer-panel-${tab.toLowerCase()}`;

interface StepsProps {
  readonly bridge: TokamaBridge;
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  readonly onOpenAgent: ItemDrawerProps["onOpenAgent"];
  /** The step that stopped: its latest output starts unfolded. */
  readonly unfold?: number | undefined;
}

function Steps({ bridge, item, setup, onOpenAgent, unfold }: StepsProps) {
  if (item.steps.length === 0) return <Placeholder>{TEXT.noSteps}</Placeholder>;
  const agents = setup?.agents ?? [];
  const connections = setup?.connections ?? [];
  const track = trackOf(item, agents).steps;
  const hasDiff = itemHasDiff(item, setup);
  return (
    <ol className="steps">
      {item.steps.map((step, index) => {
        // The state is a word: "✓ passed", "running", "next", "✕ failed", "⏸ needs you".
        const state = track[index]!;
        const mark = state.mark.word === "done" ? markOf("passed") : state.mark;
        const agent = stepAgent(step, agents);
        const tip = agentInfo(item, index, setup);
        const ran = launchOf(step);
        const unfolded = index === unfold ? shownAttempt(step) : undefined;
        const stopped = stepStoppedLine(step);
        const envLine = stepEnvLine(step);
        const followUps = followUpAttempts(step.attempts ?? []);
        const used = usedText(serversOf(step.attempts ?? []), ROW_SERVERS);
        return (
          <li key={index} className="step" data-state={step.state}>
            <div className="step-body">
              <p className="step-name">
                {step.name} <StatusMark status={mark} word="visible" markless={state.show === "word"} />
              </p>
              <div className="step-where">
                {tip === undefined ? (
                  <AgentChip agent={agent} coloured />
                ) : (
                  <AgentLabel info={tip} onOpen={onOpenAgent} coloured />
                )}
                {tip?.cliId !== undefined && (
                  <>
                    {" "}
                    <span className="step-tool">
                      · <ToolMark cliId={tip.cliId} />
                    </span>
                  </>
                )}
                {" "}
                <span>· {whereLine(step, agents, connections, hasDiff)}</span>
                {item.commitByItself === true && index === item.steps.length - 1 && <span className="step-commit"> · {TEXT.commitsByItself}</span>}
                {/* What the step ran with decides, also when its agent can no longer be resolved. */}
                {(ran === undefined ? tip?.access?.shellForcedOn === true : ran.shellForcedOn === true) && (
                  <span className="step-warn" title={CODEX_SHELL_WARNING}>
                    <StatusMark status={markOf("warning")} className="symbol" /> {TEXT.shellForced}
                  </span>
                )}
              </div>
              {(step.detail !== undefined || stepTimes(step).length > 0 || used !== undefined) && (
                <p className="step-detail mono">
                  {(step.detail !== undefined || stepTimes(step).length > 0) && <LinkedText text={[...(step.detail === undefined ? [] : [step.detail]), ...stepTimes(step)].join(" · ")} />}
                  {/* The servers' names stay outside LinkedText: they are text, never a link. */}
                  {used !== undefined && ((step.detail !== undefined || stepTimes(step).length > 0) ? ` · ${used}` : used)}
                </p>
              )}
              {stopped !== undefined && <p className="step-stopped">{stopped}</p>}
              {envLine !== undefined && <p className="step-env mono">{envLine}</p>}
              {step.attempts !== undefined && step.attempts.length > 0 && (
                <ol className="step-attempts" aria-label={`${step.name}: ${TEXT.attempts}`}>
                  {step.attempts.map((attempt) => {
                    const line = attemptLine(attempt, followUps.get(attempt.attempt));
                    const took = attemptTime(attempt);
                    return (
                      <li key={attempt.attempt} className="step-attempt">
                        <span className="mono">
                          {/* An attempt that runs has no mark: the step's own word says it. */}
                          {attempt.result !== undefined && (
                            <span className="mark" data-tone={line.mark.tone} aria-hidden="true">
                              {line.mark.symbol}
                            </span>
                          )}
                          <LinkedText text={took === undefined ? line.text : `${line.text} · ${took}`} />
                        </span>
                        {/* Only an ended attempt of an agent's step has an output. */}
                        {step.agentId !== undefined && attempt.result !== undefined && (
                          <AttemptOutput
                            bridge={bridge}
                            itemId={item.id}
                            stepIndex={index}
                            attempt={attempt.attempt}
                            label={`${step.name}, ${TEXT.attempt(attempt.attempt)}: ${TEXT.output}`}
                            unfolded={attempt.attempt === unfolded}
                          />
                        )}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** An attempt's output, collapsed; it is asked for the first time the engineer opens it. */
function AttemptOutput({
  bridge,
  itemId,
  stepIndex,
  attempt,
  label,
  unfolded,
}: {
  readonly bridge: TokamaBridge;
  readonly itemId: string;
  readonly stepIndex: number;
  readonly attempt: number;
  readonly label: string;
  /** Starts open: the output of the step that stopped. */
  readonly unfolded: boolean;
}) {
  const [open, setOpen] = useState(unfolded);
  // Once opened, the answer stays when it is folded again.
  const [opened, setOpened] = useState(unfolded);
  const output = useStepOutput(bridge, itemId, stepIndex, attempt, opened ? `${stepIndex} ${attempt}` : undefined);
  // The stop decision can arrive after the attempt's end: the output then opens as it comes.
  useEffect(() => {
    if (unfolded) {
      setOpen(true);
      setOpened(true);
    }
  }, [unfolded]);
  return (
    <Section
      level="attempt"
      className="attempt-output"
      title={TEXT.output}
      spokenFacts={label}
      open={open}
      onToggle={() => {
        setOpen(!open);
        setOpened(true);
      }}
    >
      {() => output !== undefined && <StepOutput state={output} label={label} />}
    </Section>
  );
}

function ConfirmStop({ busy, onStop, onCancel }: { readonly busy: boolean; readonly onStop: () => void; readonly onCancel: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="drawer-confirm" role="group" aria-label={TEXT.stopConfirm}>
      <p>{TEXT.stopQuestion}</p>
      <div className="choices">
        <Button variant="danger" disabled={busy} onClick={onStop}>
          {TEXT.stopConfirm}
        </Button>
        <Button variant="secondary" ref={cancel} onClick={onCancel}>
          {TEXT.stopCancel}
        </Button>
      </div>
    </div>
  );
}
