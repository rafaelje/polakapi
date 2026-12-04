import { describe, expect, it, vi } from "vitest";
import { invoke } from "../../shared/tauri/invoke";
import { ConversationFileLinks } from "./conversation-file-links";

vi.mock("../../shared/tauri/invoke", () => ({
  invoke: vi.fn().mockResolvedValue({
    "src/foo.ts": { path: "/project/src/foo.ts", href: "file:///project/src/foo.ts" },
  }),
}));

describe("ConversationFileLinks", () => {
  it("renders known paths immediately instead of asking again on every refresh", async () => {
    const files = new ConversationFileLinks("pty");
    const first = document.createElement("p");
    first.append(files.text("see src/foo.ts and gone.ts"));
    await vi.waitFor(() => expect(first.querySelector("a")?.title).toBe("/project/src/foo.ts"));
    expect(first.querySelector("span")).toBeNull();

    const again = document.createElement("p");
    again.append(files.text("see src/foo.ts and gone.ts"));
    expect(again.innerHTML).toBe(first.innerHTML);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
