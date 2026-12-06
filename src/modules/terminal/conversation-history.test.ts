import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "../../shared/tauri/invoke";
import { ConversationHistory } from "./conversation-history";

vi.mock("../../shared/tauri/invoke", () => ({ invoke: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("reads new activity promptly and coalesces terminal redraws while a tab is active", async () => {
  vi.useFakeTimers();
  const read = vi.mocked(invoke).mockReset().mockResolvedValue(null);
  const history = new ConversationHistory("pty", vi.fn(), () => true);
  history.setActive(true);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 5; i++) {
    history.outputChanged();
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50);
  expect(read).toHaveBeenCalledTimes(2);
  history.outputChanged();
  history.setActive(false);
  await vi.advanceTimersByTimeAsync(1200);
  expect(read).toHaveBeenCalledTimes(2);
});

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

it("applies usage-only pages and keeps the reading scoped to its session", async () => {
  vi.useFakeTimers();
  const usage = { used: 4200, limit: 10000, estimated: false };
  const page = { more: false, turns: [], reset: false, cursor: { sessionId: "first", offset: 1 } };
  vi.mocked(invoke)
    .mockReset()
    .mockResolvedValueOnce({ ...page, reset: true })
    .mockResolvedValueOnce({ ...page, context: usage })
    .mockResolvedValueOnce(page)
    .mockResolvedValue(null);
  let title = "first";
  const changed = vi.fn();
  const history = new ConversationHistory(
    "pty",
    changed,
    () => true,
    () => title,
  );
  try {
    history.setActive(true);
    await vi.advanceTimersByTimeAsync(1200);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(history.context).toEqual(usage);
    await vi.advanceTimersByTimeAsync(1200);
    expect(history.context).toEqual(usage);
    title = "second";
    expect(history.context).toBeNull();
    await vi.advanceTimersByTimeAsync(1200);
    expect(history.context).toBeNull();
  } finally {
    history.setActive(false);
  }
});
