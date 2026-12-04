import { activityElement } from "./conversation-activity";
import { expect, it, vi } from "vitest";
import { claudePrompt, codexPermission, ConversationPermission } from "./conversation-permission";
import { renderConversationText } from "./conversation-content";
import { withLiveTurns } from "./conversation-history";
import { codexTitleSettings, footerSettings } from "./conversation-settings";

const screen = [
  "Folder access",
  "/tmp/review",
  "",
  "Trust this folder? Folder settings can run code.",
  "› 1. Trust and continue",
  "  2. Back to Agent Command Center",
  "",
  "enter continue · esc back",
];
it("mirrors a live trust prompt and confirms only the clicked option after the native selection moves", async () => {
  const initial = codexPermission(screen)!;
  expect(initial.body).toContain("/tmp/review");
  expect(codexPermission([...screen, "› Write a message"])).toBeUndefined();
  let current: typeof initial | undefined = initial;
  const write = vi.fn((s: string) => {
    current = s === "\r" ? undefined : { ...initial, selected: 1 };
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
  );
  panel.update(initial);
  expect(write).not.toHaveBeenCalled();
  panel.el.querySelectorAll("button")[1].click();
  await vi.waitFor(() => expect(write.mock.calls.map((c) => c[0])).toEqual(["\x1b[B", "\r"]));
});

const question = [
  "    example-kanban.html",
  "  ⎿  Shell cwd was reset to /Users/me/app",
  "─".repeat(80),
  "←  ☐ Tema  ☐ Estilo  ✔ Submit  →",
  "",
  "¿Qué quieres que muestre el diagrama sencillo?",
  "",
  "❯ 1. Tráfico app local (Recomendado)",
  "     Arquitectura: MobileApp → mitmproxy :9080 → nginx api-proxy",
  "  2. Flujo de promos de packs",
  "     Flujo: lobby carga promos de service-packs",
  "  3. Ejemplo genérico",
  "     Un diagrama demo cualquiera solo para ver el estilo del skill.",
  "  4. Type something.",
  "─".repeat(80),
  "  5. Chat about this",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
];

it("reads Claude's multiple-choice questions with their tabs, descriptions and free answer", () => {
  expect(claudePrompt(question)).toEqual({
    title: "¿Qué quieres que muestre el diagrama sencillo?",
    body: "",
    options: [
      "Tráfico app local (Recomendado)",
      "Flujo de promos de packs",
      "Ejemplo genérico",
      "Type something.",
      "Chat about this",
    ],
    details: [
      "Arquitectura: MobileApp → mitmproxy :9080 → nginx api-proxy",
      "Flujo: lobby carga promos de service-packs",
      "Un diagrama demo cualquiera solo para ver el estilo del skill.",
      "",
      "",
    ],
    selected: 0,
    input: 3,
    tabs: [
      { label: "Tema", done: false },
      { label: "Estilo", done: false },
      { label: "Submit", done: true },
    ],
    cancel: true,
  });
  expect(claudePrompt([...question.slice(0, -1), "esc to interrupt"])).toBeUndefined();
  expect(
    claudePrompt(["❯ 1. a list in a reply", "  2. second", "", "? for shortcuts"]),
  ).toBeUndefined();
});

it("reads Claude's tool permission with the command it would run", () => {
  const prompt = claudePrompt([
    "─".repeat(60),
    " Bash command",
    "",
    "   npm test -- --watch=false",
    "   Run the unit tests",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and don't ask again for npm test commands in /Users/me/app",
    "   3. No, and tell Claude what to do differently (esc)",
    "",
    " Esc to cancel · Tab to amend · ctrl+e to explain",
  ])!;
  expect(prompt.title).toBe("Do you want to proceed?");
  expect(prompt.body).toBe("Bash command\n\n  npm test -- --watch=false\n  Run the unit tests");
  expect(prompt.options).toHaveLength(3);
});

it("types a free answer into Claude's own option and can cancel the question", async () => {
  let current = claudePrompt(question);
  const write = vi.fn((s: string) => {
    if (s === "\x1b[B") current = { ...current!, selected: current!.selected + 1 };
    if (s === "\r" || s === "\x1b") current = undefined;
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
    "Claude",
  );
  panel.update(current);
  expect(panel.el.getAttribute("aria-label")).toBe("Claude needs your answer");
  expect(
    [...panel.el.querySelectorAll(".conversation-prompt-tabs li")].map((li) => li.className),
  ).toEqual(["", "", "is-done"]);
  const field = panel.el.querySelector<HTMLInputElement>(".conversation-choice-input input")!;
  field.value = "Solo el login";
  field.form!.requestSubmit();
  await vi.waitFor(() =>
    expect(write.mock.calls.map((c) => c[0])).toEqual([
      "\x1b[B",
      "\x1b[B",
      "\x1b[B",
      "Solo el login",
      "\r",
    ]),
  );

  current = claudePrompt(question);
  write.mockClear();
  panel.update(undefined);
  panel.update(current);
  panel.el.querySelector<HTMLButtonElement>(".conversation-prompt-cancel")!.click();
  expect(write).toHaveBeenCalledWith("\x1b");
});

it("does not confirm when the options change under a pending answer", async () => {
  const original = claudePrompt(question)!;
  let current = original;
  const write = vi.fn((_data: string) => {
    current = {
      ...original,
      options: ["Delete the branch", ...original.options.slice(1)],
      selected: 1,
    };
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
    "Claude",
  );
  panel.update(original);
  panel.el.querySelectorAll<HTMLButtonElement>(".conversation-choice")[1].click();
  await new Promise((r) => setTimeout(r, 80));
  expect(write.mock.calls.map((call) => call[0])).toEqual(["\x1b[B"]);
});

it("does not press Enter when the prompt changes while a free answer is typed", async () => {
  const original = claudePrompt(question)!;
  let current: typeof original | undefined = original;
  const write = vi.fn((data: string) => {
    if (data === "\x1b[B") current = { ...current!, selected: current!.selected + 1 };
    else if (data !== "\r") current = { ...original, title: "Allow this command?", selected: 0 };
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
    "Claude",
  );
  panel.update(original);
  const field = panel.el.querySelector<HTMLInputElement>(".conversation-choice-input input")!;
  field.value = "Only the login";
  field.form!.requestSubmit();
  await new Promise((r) => setTimeout(r, 400));
  expect(write.mock.calls.map((call) => call[0])).toEqual([
    "\x1b[B",
    "\x1b[B",
    "\x1b[B",
    "Only the login",
  ]);
});

it("still confirms a free answer after Claude shows it in place of Type something", async () => {
  const original = claudePrompt(question)!;
  let current: typeof original | undefined = original;
  const write = vi.fn((data: string) => {
    if (data === "\x1b[B") current = { ...current!, selected: current!.selected + 1 };
    else if (data === "\r") current = undefined;
    else {
      const options = original.options.map((label, i) => (i === 3 ? data : label));
      current = { ...original, options, selected: 3, input: undefined };
    }
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
    "Claude",
  );
  panel.update(original);
  const field = panel.el.querySelector<HTMLInputElement>(".conversation-choice-input input")!;
  field.value = "Only the login";
  field.form!.requestSubmit();
  await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith("\r"));
});

it("never answers a replacement prompt with a different command or folder", async () => {
  const original = codexPermission(screen)!;
  let current = original;
  const write = vi.fn(() => {
    current = { ...original, body: "/tmp/other", selected: 1 };
    return Promise.resolve();
  });
  const panel = new ConversationPermission(
    () => current,
    write,
    () => {},
  );
  panel.update(original);
  panel.el.querySelectorAll("button")[1].click();
  await new Promise((r) => setTimeout(r, 65));
  expect(write).toHaveBeenCalledTimes(1);
});

it("renders structured and native Claude tables, source code and links without duplicating painted terminal output", () => {
  const answer =
    "## Stack\n\n| Layer | Version |\n|---|---|\n| Runtime | Node 22 |\n| Web | React |\n\n- **Tests** passed";
  const fragment = renderConversationText(answer, true);
  expect(fragment.querySelectorAll("th")).toHaveLength(2);
  expect(fragment.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(fragment.querySelector("li strong")?.textContent).toBe("Tests");
  const box = "┌─────┬─────┐\n│Name │Value│\n├─────┼─────┤\n│App  │22   │\n└─────┴─────┘";
  expect(renderConversationText(box, true).querySelector("td")?.textContent).toBe("App");
  const saved = [
    { role: "user", text: "Review" },
    { role: "assistant", text: answer },
  ] as const;
  expect(withLiveTurns([...saved], [saved[0], { role: "assistant", text: box }], true)).toEqual(
    saved,
  );
});

it("keeps the exact Codex thread identity while reading live settings and Claude plan mode", () => {
  const id = "01a2356c-2df5-7642-b822-fcb82...";
  expect(codexTitleSettings(id + " | gpt-5.4 | low")).toEqual({
    id,
    settings: { model: "gpt-5.4", effort: "low" },
  });
  expect(footerSettings("codex", ["gpt-5.4 high · Full Access · /project"])).toMatchObject({
    access: "danger-full-access",
  });
  expect(footerSettings("claude", ["⏸ plan mode on (shift+tab to cycle)"])).toEqual({
    access: "plan",
  });
});

it("gives Claude, structured Codex, and native Codex commands the same collapsed row", () => {
  const command = "git status --short --branch";
  const tools = [
    {
      role: "tool",
      text: "Bash",
      callId: "a",
      detail: JSON.stringify({ command, description: "Inspect changes" }),
      output: "main",
    },
    {
      role: "tool",
      text: "exec_command",
      callId: "b",
      detail: JSON.stringify({ cmd: command }),
      output: "main",
    },
    { role: "tool", text: "Ran " + command, detail: "main" },
  ] as const;
  const boxes = tools.map((turn) => activityElement(turn));
  for (const box of boxes) {
    expect(box.className).toBe("conversation-activity activity-command");
    expect(box.querySelector("summary strong")?.textContent).toBe("Run");
    expect(box.querySelector("summary code")).toBeNull();
    expect(box.hasAttribute("open")).toBe(false);
  }
  expect(
    boxes.map((box) => box.querySelector(".conversation-activity-target")?.textContent),
  ).toEqual(["Inspect changes", command, command]);
  expect(boxes[0].querySelector("pre")?.textContent).toBe(command);
});

it("preserves the command, reason, and scope of the three native Codex approval choices", () => {
  const request = codexPermission([
    "Would you like to run the following command?",
    "Environment: local",
    "Reason: Print a marker?",
    "$ echo marker",
    "› 1. Yes, proceed (y)",
    "2. Yes, and don't ask again for commands that start with echo marker (p)",
    "3. No, and tell Codex what to do differently (esc)",
    "Press enter to confirm or esc to cancel",
  ]);
  expect(request?.body).toContain("$ echo marker");
  expect(request?.options).toHaveLength(3);
  expect(request?.options[1]).toContain("don't ask again");
});
