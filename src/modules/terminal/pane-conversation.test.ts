import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { invoke } from "../../shared/tauri/invoke";
import { PaneConversation } from "./pane-conversation";
import { activityElement } from "./conversation-activity";
import { renderConversationText } from "./conversation-content";
import type { ConversationAgent } from "./conversation-screen";
import type * as ImagePaste from "./terminal-image-paste";
import { savePastedImage } from "./terminal-image-paste";

vi.mock("../../shared/tauri/invoke", () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock("./terminal-image-paste", async (importOriginal) => ({
  ...(await importOriginal<typeof ImagePaste>()),
  savePastedImage: vi.fn().mockResolvedValue("/tmp/fixture.png"),
}));

const dispose: Array<() => void> = [];
afterEach(() => {
  dispose.splice(0).forEach((stop) => stop());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function fixture(
  agent: ConversationAgent,
  write = vi.fn<(data: string) => Promise<void>>().mockResolvedValue(undefined),
) {
  const pane = document.createElement("div");
  const menu = document.createElement("button");
  const body = document.createElement("div");
  const native = document.createElement("textarea");
  const term = new Terminal({ allowProposedApi: true, rows: 10 });
  pane.append(menu, body);
  body.append(native);
  document.body.append(pane);
  vi.spyOn(term, "focus").mockImplementation(() => native.focus());
  const ptyId = crypto.randomUUID();
  const chat = new PaneConversation({
    pane,
    menu,
    body,
    term,
    agent,
    ptyId,
    write,
  });
  dispose.push(() => {
    chat.dispose();
    term.dispose();
  });
  const screen =
    agent === "codex"
      ? "› First?\r\n• Yes.\r\n› \r\n? for shortcuts\x1b[3;3H"
      : "❯ First?\r\n⏺ Yes.\r\n────────────\r\n❯  \r\n────────────\x1b[4;3H";
  await new Promise<void>((resolve) => term.write("\x1b[?2004h" + screen, resolve));
  chat.setAvailable(true);
  const input = pane.querySelector<HTMLTextAreaElement>(".pane-conversation textarea")!;
  const type = (text: string) => {
    input.value = text;
    input.dispatchEvent(new Event("input"));
  };
  const key = (target: HTMLElement, key: string, init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };
  return { pane, body, chat, native, input, write, type, key, term, ptyId };
}

describe("tab conversations", () => {
  it.each(["claude", "codex"] as const)(
    "opens verified project files from a %s conversation",
    async (agent) => {
      const file = "/project/bin/review.js";
      const link = { path: file, href: "file:///project/bin/review.js" };
      const message = [
        "| File | Purpose |",
        "| --- | --- |",
        "| `bin/review.js` | Runs the review. |",
        "",
        "Also see bin/review.js, [the **entry point**](./bin/review.js), and `missing.ts`.",
        "",
        "```sh",
        "cat bin/review.js",
        "```",
      ].join("\n");
      const rpc = vi.mocked(invoke).mockClear();
      const previous = rpc.getMockImplementation();
      rpc.mockImplementation((command) => {
        if (command === "agent_conversation")
          return Promise.resolve({
            cursor: { sessionId: "fixture", offset: 42 },
            reset: true,
            more: false,
            turns: [
              { role: "user", text: "First?" },
              { role: "assistant", text: message },
            ],
          });
        if (command === "conversation_file_links")
          return Promise.resolve({ "bin/review.js": link, "./bin/review.js": link });
        return Promise.resolve(null);
      });
      try {
        const f = await fixture(agent);
        await vi.waitFor(() =>
          expect(f.pane.querySelector("td code a")?.textContent).toBe("bin/review.js"),
        );
        const reply = f.pane.querySelector("td")!.closest("article")!;
        expect([...reply.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
          "bin/review.js",
          "bin/review.js",
          "the entry point",
        ]);
        expect(reply.querySelector("a strong")?.textContent).toBe("entry point");
        expect(reply.querySelector("td a")?.getAttribute("href")).toBe(link.href);
        expect(reply.querySelector("pre a")).toBeNull();
        expect(reply.textContent).toContain("missing.ts");
        expect(rpc).toHaveBeenCalledWith(
          "conversation_file_links",
          {
            ptyId: f.ptyId,
            paths: ["bin/review.js", "./bin/review.js", "missing.ts"],
          },
          { toastOnError: false },
        );
        reply.querySelector("a")!.click();
        await vi.waitFor(() =>
          expect(rpc).toHaveBeenCalledWith("open_local_path", { path: file, editor: null }),
        );
      } finally {
        if (previous) rpc.mockImplementation(previous);
      }
    },
  );

  it.each(["claude", "codex"] as const)(
    "toggles %s in both directions with focus and draft intact",
    async (agent) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
      const f = await fixture(agent);
      f.chat.focus();
      f.type("unsent");
      expect(f.key(f.input, "e", { metaKey: true }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(f.native);
      expect(f.write).not.toHaveBeenCalled();
      expect(f.key(f.native, "e", { metaKey: true }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(f.input);
      expect(f.input.value).toBe("unsent");
      expect(f.pane.querySelectorAll(".conversation-message")).toHaveLength(2);
      f.chat.setAvailable(false);
      expect(f.body.inert).toBe(false);
      expect(f.key(f.native, "e", { metaKey: true }).defaultPrevented).toBe(false);
    },
  );

  it("isolates panes, handles Ctrl+Shift+E, and retries failed writes without losing the draft", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const a = await fixture("codex"),
      b = await fixture("claude");
    a.type("separate draft");
    a.chat.setAvailable(false);
    b.type("hello");
    b.key(b.input, "E", { ctrlKey: true, shiftKey: true });
    expect(b.chat.visible).toBe(false);
    b.key(b.native, "E", { ctrlKey: true, shiftKey: true });
    b.write.mockRejectedValueOnce(new Error("offline"));
    b.key(b.input, "Enter", { shiftKey: true });
    expect(b.write).not.toHaveBeenCalled();
    b.key(b.input, "Enter", {});
    await vi.waitFor(() => expect(b.input.readOnly).toBe(false));
    expect(b.input.value).toBe("hello");
    b.key(b.input, "Enter", {});
    await vi.waitFor(() => expect(b.input.value).toBe(""));
    expect(b.write).toHaveBeenLastCalledWith("\x1b[200~hello\x1b[201~\r");
    a.chat.setAvailable(true);
    expect(a.input.value).toBe("separate draft");
    expect(a.write).not.toHaveBeenCalled();
  });

  it("previews an image and sends its saved path only on submit", async () => {
    const f = await fixture("codex");
    const picker = f.pane.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["image"], "shot.png", { type: "image/png" });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
    Object.defineProperty(picker, "files", { value: [file] });
    picker.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(f.pane.querySelector("img[alt='shot.png']")).not.toBeNull());
    expect(savePastedImage).toHaveBeenCalledWith(file);
    expect(f.write).not.toHaveBeenCalled();
    f.key(f.input, "Enter", {});
    await vi.waitFor(() =>
      expect(f.write).toHaveBeenCalledWith("\x1b[200~/tmp/fixture.png\x1b[201~\r"),
    );
  });

  it("shows published reasoning and expandable tool inputs, output and errors", () => {
    const thought = activityElement({
      role: "reasoning",
      text: "**Checking the note**\n\nReading the file.",
    });
    expect(thought.hasAttribute("open")).toBe(true);
    expect(thought.querySelector("strong")?.textContent).toBe("Checking the note");
    const tool = activityElement({
      role: "tool",
      text: "exec_command",
      callId: "abc",
      detail: '{"cmd":"cat note.txt"}',
      output: "<img>not found",
      failed: true,
    });
    expect(tool.querySelector("summary")?.textContent).toContain("cat note.txt");
    expect(tool.querySelector("summary")?.textContent).toContain("Error");
    expect(tool.querySelector("img")).toBeNull();
    expect(tool.querySelectorAll("pre")[1].textContent).toBe("<img>not found");
  });

  it("renders agent markup and links as inert text and explicit links", () => {
    const node = renderConversationText(
      "<img src=x> **bold** [docs](https://example.org) /tmp/file.ts",
      true,
    );
    expect(node.querySelector("img")).toBeNull();
    expect(node.querySelector("strong")?.textContent).toBe("bold");
    expect([...node.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "docs",
      "/tmp/file.ts",
    ]);
  });
});
