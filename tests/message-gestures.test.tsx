import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageItem } from "@/components/MessageItem";
import { nativeBridge } from "@/native/bridge";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore, type V1Message } from "@/store/workspace-store";

const message: V1Message = {
  id: "m1", conversationId: "room", senderId: "peer", senderName: "苏沐",
  plainText: "周六见", createdAt: "2026-11-20T11:20:00Z", reactions: {},
};
const point = (clientX: number, clientY = 80, identifier = 1) => ({ clientX, clientY, identifier });
const start = (target: Element) => fireEvent.touchStart(target, { touches: [point(180)] });
const move = (target: Element, x: number, y = 80) => fireEvent.touchMove(target, { touches: [point(x, y)] });
const release = (target: Element, x = 180, y = 80) => fireEvent.touchEnd(target, {
  cancelable: true, touches: [], changedTouches: [point(x, y)],
});
const hold = () => act(() => { vi.advanceTimersByTime(1200); });

function show(patch: Partial<V1Message> = {}, editing = false) {
  const reply = vi.fn(), inspect = vi.fn(), mention = vi.fn();
  const props = {
    msg: { ...message, ...patch }, isGroup: true, isOwn: false, editing, onQuickReply: reply,
    onInspectReaction: inspect, onMentionSender: mention,
  };
  const view = render(<MessageItem {...props} />);
  return { ...view, props, reply, inspect, mention, row: view.container.firstElementChild as HTMLElement };
}

describe("message touch gestures", () => {
  const actions = vi.fn(), react = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(nativeBridge, "haptic").mockImplementation(() => {});
    useNavStore.setState({ setActionMessageId: actions, profileSheetUserId: null });
    useWorkspaceStore.setState({ toggleReaction: react, recalledDrafts: { m1: { text: "撤回前的消息" } } });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    useNavStore.setState(useNavStore.getInitialState(), true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it.each(["timer", "native", "both"])("opens one menu and consumes only its release (%s)", (source) => {
    const { row, reply, mention } = show();
    start(row);
    if (source === "native") fireEvent.contextMenu(row);
    hold();
    if (source === "both") fireEvent.contextMenu(row);
    move(row, 108);
    // WebView sends a click to the newly opened sheet if touchend isn't canceled.
    expect(release(row, 108)).toBe(false);
    expect(actions).toHaveBeenCalledExactlyOnceWith("m1");
    expect(reply).not.toHaveBeenCalled();
    const name = screen.getByRole("button", { name: "提及 苏沐" });
    start(name);
    expect(release(name)).toBe(true);
    fireEvent.click(name);
    expect(mention).toHaveBeenCalledExactlyOnceWith("peer", "苏沐");
    hold();
    expect(actions).toHaveBeenCalledTimes(1);
  });

  it("retains an accessible time for same-minute arrivals and reveals it on location or selection", () => {
    const view = show();
    const time = () => view.container.querySelector("time");
    const run = { ...view.props, groupedWithPrev: true, repeatedMinute: true };
    view.rerender(<MessageItem {...run} />);
    expect(time()).toHaveAttribute("datetime", message.createdAt);
    expect(time()?.parentElement).toHaveClass("opacity-0");
    view.rerender(<MessageItem {...run} highlighted />);
    expect(time()?.parentElement).not.toHaveClass("opacity-0");
    view.rerender(<MessageItem {...run} repeatedMinute={false} />);
    expect(time()?.parentElement).not.toHaveClass("opacity-0");
    view.rerender(<MessageItem {...run} isOwn />);
    expect(time()?.parentElement).not.toHaveClass("opacity-0");
  });

  it("gives the reaction inspector exclusive ownership of a hold and still toggles on a fresh tap", () => {
    const { inspect } = show({ reactions: { "👍": { count: 1, reactedByMe: false, users: ["peer"] } } });
    const target = screen.getByRole("button", { name: "👍，1 人回应" });
    start(target);
    hold();
    fireEvent.contextMenu(target);
    expect(release(target)).toBe(false);
    expect(inspect).toHaveBeenCalledExactlyOnceWith("👍", ["peer"]);
    expect(actions).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
    start(target);
    expect(release(target)).toBe(true);
    fireEvent.click(target);
    expect(react).toHaveBeenCalledExactlyOnceWith("room", "m1", "👍");
  });

  it.each(["return", "vertical", "cancel", "second finger", "release at origin"])(
    "cancels a reply after crossing its threshold and then changing course (%s)", (scenario) => {
      const { row, reply } = show();
      start(row);
      move(row, 120);
      expect(row.style.transform).toContain("-60px");
      if (scenario === "return") move(row, 180);
      if (scenario === "vertical") move(row, 120, 212);
      if (scenario === "second finger") fireEvent.touchStart(document.body, { touches: [point(120), point(222, 42, 2)] });
      if (scenario === "cancel") fireEvent.touchCancel(row);
      if (scenario !== "release at origin") expect(row.style.transform).toBe("");
      release(row, scenario === "release at origin" ? 180 : 120);
      hold();
      expect(actions).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      expect(row.style.transform).toBe("");
    },
  );

  it.each(["scroll", "second finger", "pointer cancel", "unmount", "recall", "selection"])(
    "disarms a pending hold on %s", (scenario) => {
      const { row, unmount, props, rerender } = show();
      start(row);
      if (scenario === "scroll") fireEvent.scroll(document.body);
      if (scenario === "second finger") fireEvent.touchStart(document.body, { touches: [point(180), point(200, 0, 2)] });
      if (scenario === "pointer cancel") fireEvent.pointerCancel(row);
      if (scenario === "unmount") unmount();
      if (scenario === "recall") rerender(<MessageItem {...props} msg={{ ...message, recalledAt: message.createdAt }} />);
      if (scenario === "selection") rerender(<MessageItem {...props} selectMode />);
      hold();
      expect(actions).not.toHaveBeenCalled();
    },
  );

  it.each(["sending", "failed", "hidden", "editing", "recalled"] as const)(
    "does not offer a swipe action while %s", (state) => {
      const { row, reply } = show(state === "sending" || state === "failed" ? { status: state } :
        { hiddenByCurrentUser: state === "hidden", recalledAt: state === "recalled" ? message.createdAt : undefined },
      state === "editing");
      start(row);
      move(row, 120);
      expect(row.style.transform).toBe("");
      release(row, 120);
      expect(reply).not.toHaveBeenCalled();
      expect(nativeBridge.haptic).not.toHaveBeenCalled();
    },
  );

  it("replies once on a committed swipe and leaves the next press untouched", () => {
    const { row, reply } = show({ status: "sent" });
    start(row);
    move(row, 120);
    move(row, 112);
    release(row, 110);
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "m1" }));
    expect(nativeBridge.haptic).toHaveBeenCalledTimes(1);
    expect(row.style.transform).toBe("");
    start(row);
    expect(release(row)).toBe(true);
    hold();
    expect(actions).not.toHaveBeenCalled();
  });

  it("marks a located bubble independently of whole-row message selection", () => {
    const { props, row, rerender } = show();
    rerender(<MessageItem {...props} highlighted />);
    expect(row).toHaveAttribute("aria-current", "location");
    const ring = screen.getByText("周六见").closest(".outline-2");
    expect(ring).not.toBeNull();
    expect(ring).not.toContainElement(screen.getByRole("button", { name: "查看 苏沐 名片" }));
    expect(screen.queryByRole("button", { name: /^选择消息/ })).toBeNull();
    rerender(<MessageItem {...props} selectMode selected />);
    expect(row).not.toHaveAttribute("aria-current");
    expect(screen.getByText("周六见").closest(".outline-2")).toBeNull();
    expect(screen.getByRole("button", { name: /^选择消息/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps sender and mention text readable without replacing a draft during editing", () => {
    const { props, rerender, mention } = show({ blocks: [{ type: "mention", userId: "other", label: "林溪" }] }, true);
    expect(screen.queryByRole("button", { name: /提及|@林溪/ })).toBeNull();
    fireEvent.click(screen.getByText("苏沐"));
    fireEvent.click(screen.getByText("@林溪"));
    expect(mention).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "查看 苏沐 名片" }));
    expect(useNavStore.getState().profileSheetUserId).toBe("peer");
    rerender(<MessageItem {...props} isOwn msg={{ ...message, recalledAt: message.createdAt }} />);
    expect(screen.queryByText("重新编辑")).toBeNull();
    rerender(<MessageItem {...props} isOwn editing={false} msg={{ ...message, recalledAt: message.createdAt }} />);
    expect(screen.getByText("重新编辑")).toBeVisible();
  });
});
