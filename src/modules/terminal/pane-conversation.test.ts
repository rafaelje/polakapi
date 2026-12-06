import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { invoke } from "../../shared/tauri/invoke";
import { PaneConversation } from "./pane-conversation";
import { applyAgentEvents } from "./agent-state";
import { activityElement } from "./conversation-activity";
import { renderConversationText } from "./conversation-content";
import type { ConversationAgent } from "./conversation-screen";
import type * as ImagePaste from "./terminal-image-paste";
import { savePastedImage } from "./terminal-image-paste";
import { formatPathsForShell } from "./terminal-drop";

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
      : agent === "agy"
        ? "> First?\r\n\r\n  Yes.\r\n────────────\r\n> \r\n────────────\x1b[5;3H"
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
  it("shows the latest measurement beside Send, including estimated and unknown windows", async () => {
    const page = {
      cursor: { sessionId: "context", offset: 1 },
      reset: true,
      turns: [],
      more: false,
    };
    const usage: { used: number | null; limit: number | null; estimated: boolean } = {
      used: 84_000,
      limit: 200_000,
      estimated: true,
    };
    await vi.mocked(invoke).withImplementation(
      (command) =>
        Promise.resolve(
          command === "agent_conversation" ? { ...page, context: { ...usage } } : null,
        ),
      async () => {
        const f = await fixture("claude");
        const meter = f.pane.querySelector<HTMLElement>(".conversation-context")!;
        expect(meter.nextElementSibling?.className).toBe("conversation-send");
        await vi.waitFor(() => expect(meter.getAttribute("aria-valuenow")).toBe("42"));
        expect(meter.getAttribute("aria-valuetext")).toContain("84,000 of about 200,000");
        const tip = meter.querySelector<HTMLElement>(".conversation-context-tip")!;
        expect(tip.textContent).toContain("≈42% context used");
        expect(meter.textContent).toBe(tip.textContent);
        meter.focus();
        f.key(meter, "Escape", {});
        expect(meter.classList.contains("tip-dismissed")).toBe(true);
        usage.limit = null;
        f.chat.outputChanged();
        await vi.waitFor(() => expect(tip.textContent).toContain("Window size unavailable"));
        expect(tip.textContent).toContain("84,000 tokens used");
        expect(meter.hasAttribute("aria-valuenow")).toBe(false);
        usage.used = null;
        f.chat.outputChanged();
        await vi.waitFor(() => expect(meter.getAttribute("aria-label")).toContain("Waiting"));
      },
    );
  });

  it("sends agy messages through the existing terminal and hides unsupported settings", async () => {
    const f = await fixture("agy");
    expect(f.pane.querySelector(".conversation-context")).toBeNull();
    expect(f.pane.querySelector('[aria-label="Antigravity conversation"]')).not.toBeNull();
    expect(f.pane.querySelectorAll(".conversation-message")).toHaveLength(2);
    for (const button of f.pane.querySelectorAll<HTMLButtonElement>(".conversation-pick"))
      expect(button.hidden).toBe(true);
    f.type("hello agy");
    f.key(f.input, "Enter", {});
    await vi.waitFor(() => expect(f.input.value).toBe(""));
    expect(f.write).toHaveBeenCalledWith("\x1b[200~hello agy\x1b[201~\r");
  });
  it.each(["claude", "codex"] as const)(
    "streams %s text after a recorded tool and replaces it with the formatted reply",
    async (agent) => {
      let finished = false;
      const tool = agent === "claude" ? "Read" : "exec_command";
      const url =
        "http://127.0.0.1:8001/index.html?env=sandbox&mode=FreeToPlay&gameId=sample-1&rtp=95.0&gaffe=false&currency=USD&lang=en&platformType=Desktop";
      const cursor = { sessionId: "stream", offset: 1 };
      const initial = [
        { role: "user", text: "First?" },
        { role: "tool", text: tool, callId: "call", detail: "{}" },
      ];
      const final = {
        role: "assistant",
        text: "**The lantern is green.**\n\nOpen `" + url + "`.\n\nIts frame is blue.",
      };
      await vi.mocked(invoke).withImplementation(
        (command) =>
          Promise.resolve(
            command === "agent_conversation"
              ? {
                  cursor,
                  reset: true,
                  more: false,
                  turns: finished ? [...initial, final] : initial,
                }
              : null,
          ),
        async () => {
          const f = await fixture(agent);
          const redraw = async (text: string) => {
            const screen =
              agent === "claude"
                ? [
                    "❯ First?",
                    "  Read 1 file",
                    "⏺ " + text,
                    "        ◐ medium · /effort",
                    "────────────",
                    "❯ ",
                    "────────────",
                    "  esc to interrupt",
                  ]
                : [
                    "› First?",
                    "• Explored",
                    "  └ Read note.txt",
                    "• " + text,
                    "› ",
                    "? for shortcuts",
                  ];
            await new Promise<void>((done) =>
              f.term.write("\x1b[2J\x1b[H" + screen.join("\r\n"), done),
            );
            f.chat.outputChanged();
          };
          const answer = () =>
            f.pane.querySelector(".conversation-turns > .conversation-assistant");
          await redraw("The lantern is green.");
          await vi.waitFor(() => {
            expect(f.pane.querySelector(".conversation-tool")).not.toBeNull();
            expect(answer()?.textContent).toBe("The lantern is green.");
          });
          const article = answer();
          const live = "The lantern is green.\r\n\r\n  Open " + url + ".";
          await redraw(live);
          await vi.waitFor(() => expect(answer()?.querySelector("a")?.href).toBe(url));
          const link = answer()!.querySelector("a")!;
          link.click();
          expect(invoke).toHaveBeenCalledWith("open_url", { url });
          await redraw(live + "\r\n\r\n  Its frame is blue.");
          await vi.waitFor(() => expect(answer()?.textContent).toContain("Its frame is blue."));
          expect(answer()).toBe(article);
          expect(answer()?.querySelector("a")).toBe(link);
          finished = true;
          f.chat.outputChanged();
          await vi.waitFor(
            () =>
              expect(answer()?.querySelector("strong")?.textContent).toBe("The lantern is green."),
            { timeout: 2500 },
          );
          expect(answer()).toBe(article);
          const savedLink = answer()!.querySelector<HTMLAnchorElement>("code a")!;
          expect(savedLink.href).toBe(url);
          savedLink.focus();
          savedLink.click();
          expect(
            vi
              .mocked(invoke)
              .mock.calls.filter(
                ([command, args]) =>
                  command === "open_url" && args && "url" in args && args.url === url,
              ).length,
          ).toBeGreaterThanOrEqual(2);
          expect(f.pane.querySelectorAll(".conversation-assistant")).toHaveLength(1);
        },
      );
    },
  );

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

  it("switches Claude's model from the toolbar menu", async () => {
    const rpc = vi.mocked(invoke).mockClear();
    const previous = rpc.getMockImplementation();
    rpc.mockImplementation((command) =>
      Promise.resolve(
        command === "agent_conversation_defaults"
          ? {
              model: "claude-opus-5-5",
              effort: "high",
              access: "auto",
              models: [
                {
                  id: "opus",
                  label: "Opus 5.5",
                  resolved: "claude-opus-5-5",
                  efforts: ["low", "high"],
                },
                {
                  id: "sonnet",
                  label: "Sonnet 5.5",
                  description: "Efficient",
                  efforts: ["low", "high"],
                },
              ],
            }
          : null,
      ),
    );
    try {
      const f = await fixture("claude");
      const model = f.pane.querySelector<HTMLButtonElement>(".conversation-pick-model")!;
      await vi.waitFor(() => expect(model.textContent).toBe("Opus 5.5High"));
      expect(f.pane.querySelector(".conversation-pick-access")?.textContent).toBe("Auto");
      model.click();
      const menu = document.getElementById(model.getAttribute("aria-controls")!)!;
      await vi.waitFor(() => expect(model.getAttribute("aria-expanded")).toBe("true"));
      const options = [...menu.querySelectorAll<HTMLInputElement>("fieldset:first-of-type input")];
      expect(options.map((input) => [input.value, input.checked])).toEqual([
        ["opus", true],
        ["sonnet", false],
      ]);
      expect(menu.querySelectorAll(".conversation-segments input")).toHaveLength(2);
      options[1].click();
      await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith("/model sonnet"));
    } finally {
      if (previous) rpc.mockImplementation(previous);
    }
  });

  it("attaches dropped images and inserts other dropped files as paths", async () => {
    const rpc = vi.mocked(invoke).mockClear();
    const previous = rpc.getMockImplementation();
    rpc.mockImplementation((command) =>
      Promise.resolve(command === "read_dropped_image" ? new ArrayBuffer(4) : null),
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:drop" }));
    try {
      const f = await fixture("codex");
      expect(f.chat.dropPaths(["/shots/a b.png", "/notes/todo.md"])).toBe("inserted");
      expect(f.input.value).toBe(formatPathsForShell(["/notes/todo.md"]));
      await vi.waitFor(() =>
        expect(f.pane.querySelector(".conversation-attachments img")?.getAttribute("alt")).toBe(
          "a b.png",
        ),
      );
      expect(rpc).toHaveBeenCalledWith(
        "read_dropped_image",
        { path: "/shots/a b.png" },
        expect.anything(),
      );
      f.chat.setAvailable(false);
      expect(f.chat.dropPaths(["/shots/a.png"])).toBe("hidden");
    } finally {
      if (previous) rpc.mockImplementation(previous);
    }
  });

  it("follows the agent's hook state and releases a turn the agent never closed", async () => {
    const f = await fixture("claude");
    const status = () => f.pane.querySelector(".conversation-status")?.textContent;
    applyAgentEvents([{ ptyId: f.ptyId, kind: "started" }]);
    await vi.waitFor(() => expect(status()).toBe("Working…"));
    expect(f.pane.querySelector(".conversation-status.is-working")).not.toBeNull();
    applyAgentEvents([{ ptyId: `${f.ptyId}:subagent:a`, kind: "finished" }]);
    applyAgentEvents([{ ptyId: f.ptyId, kind: "finished" }]);
    await vi.waitFor(() => expect(status()).toBe(""));
    expect(f.pane.querySelector(".conversation-status.is-working")).toBeNull();
    applyAgentEvents([{ ptyId: f.ptyId, kind: "started" }]);
    await vi.waitFor(() => expect(status()).toBe("Working…"));
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 5000);
    f.chat.outputChanged();
    await vi.waitFor(() => expect(status()).toBe(""));
    await new Promise<void>((done) =>
      f.term.write("\x1b[2J\x1b[H Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No", done),
    );
    applyAgentEvents([{ ptyId: f.ptyId, kind: "permission" }]);
    await vi.waitFor(() => expect(status()).toMatch(/^Claude is asking for permission/));
  });

  it("inserts text into the visible draft and refuses it while sending", async () => {
    const f = await fixture("claude");
    f.type("Review ");
    f.input.setSelectionRange(7, 7);
    expect(f.chat.insertDraft("'/a b.ts' ")).toBe("inserted");
    expect(f.input.value).toBe("Review '/a b.ts' ");
    expect(document.activeElement).toBe(f.input);
    f.input.readOnly = true;
    expect(f.chat.insertDraft("more")).toBe("blocked");
    expect(f.input.value).toBe("Review '/a b.ts' ");
    f.input.readOnly = false;
    f.chat.setAvailable(false);
    expect(f.chat.insertDraft("more")).toBe("hidden");
  });

  it.each(["claude", "codex", "agy"] as const)(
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
    expect(thought.querySelector("details")).toBeNull();
    expect(thought.querySelector("strong")?.textContent).toBe("Checking the note");
    expect(thought.textContent).toContain("Reading the file.");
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

  it("opens web addresses in inline code, code blocks and tool output with their full destinations", () => {
    const host = "play.dev.example.com";
    const url = "http://localhost:8001/play?q=a%26b&lang=en#round(2)";
    const body = renderConversationText(
      [`\`${host}\` and \`package.json\``, "", "```sh", `curl '${url}'`, "```"].join("\n"),
      true,
    );
    const call = activityElement({ role: "tool", text: "Bash", output: url });
    expect([...body.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://" + host,
      url,
    ]);
    const result = call.querySelector("pre a") as HTMLAnchorElement;
    expect(result.textContent).toBe(url);
    result.click();
    expect(invoke).toHaveBeenCalledWith("open_url", { url });
  });
});
