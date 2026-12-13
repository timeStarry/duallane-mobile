import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "@/App";
import { useNavStore } from "@/store/nav-store";
import { useWorkspaceStore } from "@/store/workspace-store";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("@/components/MediaLightbox", () => {
  loaded();
  return { MediaLightbox: () => <div>预览已挂载</div> };
});
vi.mock("@/screens/EntryScreen", () => ({ EntryScreen: () => <div>访客入口</div> }));

afterEach(() => {
  cleanup();
  useNavStore.setState(useNavStore.getInitialState(), true);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

it("loads the preview module only on first open and unmounts it on hardware back", async () => {
  useWorkspaceStore.setState({ authStatus: "unauthenticated", bootstrapWorkspace: vi.fn() });
  render(<App />);
  expect(screen.getByText("访客入口")).toBeVisible();
  expect(loaded).not.toHaveBeenCalled();
  expect(screen.queryByText("预览已挂载")).toBeNull();
  act(() => useNavStore.getState().setLightboxMedia({ src: "blob:private" }));
  expect(await screen.findByText("预览已挂载", {}, { timeout: 5000 })).toBeVisible();
  expect(loaded).toHaveBeenCalledTimes(1);
  act(() => { expect(useNavStore.getState().popBack()).toBe(true); });
  expect(screen.queryByText("预览已挂载")).toBeNull();
});
