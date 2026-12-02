import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "../../shared/tauri/invoke";
import { ConversationHistory } from "./conversation-history";

vi.mock("../../shared/tauri/invoke", () => ({ invoke: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("applies settings-only pages, retains idle values and clears them on a session change", async () => {
  vi.useFakeTimers();
  const change = vi.fn();
  const cursor = { sessionId: "first", offset: 1 };
  const page = { more: false, turns: [], reset: false, cursor };
  vi.mocked(invoke)
    .mockResolvedValueOnce({
      ...page,
      reset: true,
      settings: { model: "codex-a", effort: "high", access: "workspace-write" },
    })
    .mockResolvedValueOnce({ ...page, settings: { access: "danger-full-access" } })
    .mockResolvedValueOnce({ ...page, settings: {} })
    .mockResolvedValueOnce({
      ...page,
      reset: true,
      cursor: { sessionId: "second", offset: 10 },
      settings: { model: "codex-b" },
    });
  let title = "first";
  const history = new ConversationHistory(
    "pty",
    change,
    () => true,
    () => title,
  );
  try {
    history.setActive(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(history.settings.access).toBe("workspace-write");
    await vi.advanceTimersByTimeAsync(1200);
    expect(history.settings).toEqual({
      model: "codex-a",
      effort: "high",
      access: "danger-full-access",
    });
    expect(change).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1200);
    expect(change).toHaveBeenCalledTimes(2);
    title = "second";
    expect(history.settings).toEqual({});
    await vi.advanceTimersByTimeAsync(1200);
    expect(history.settings).toEqual({ model: "codex-b" });
  } finally {
    history.setActive(false);
  }
});
