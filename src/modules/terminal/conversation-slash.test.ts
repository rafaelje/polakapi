import { describe, expect, it, vi } from "vitest";
import { filterCommands, slashQuery, SlashMenu, type SlashCommand } from "./conversation-slash";

Element.prototype.scrollIntoView = vi.fn();

const key = (key: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key, cancelable: true, ...init });

function fixture(custom: SlashCommand[] = []) {
  const input = document.createElement("textarea");
  document.body.append(input);
  const run = vi.fn();
  const load = vi.fn(() => Promise.resolve(custom));
  const menu = new SlashMenu(input, "claude", load, run);
  document.body.append(menu.el);
  const type = (value: string) => {
    input.value = value;
    input.setSelectionRange(value.length, value.length);
    menu.update();
  };
  const names = () =>
    [...menu.el.querySelectorAll(".conversation-slash-name")].map((el) => el.textContent);
  return { input, menu, run, load, type, names };
}

describe("slash commands", () => {
  it("only opens while the first word of the message is a command", () => {
    expect(slashQuery("/", 1)).toBe("");
    expect(slashQuery("/com", 4)).toBe("com");
    expect(slashQuery("/compact keep tests", 19)).toBeNull();
    expect(slashQuery("fix /tmp/a", 10)).toBeNull();
    expect(slashQuery("/tmp/a", 6)).toBeNull();
  });

  it("ranks names that start with the query before partial and description matches", () => {
    const commands = [
      { name: "security-review", description: "Review changes" },
      { name: "review", description: "Review a pull request" },
      { name: "boom:create-review", description: "Open one" },
      { name: "clear", description: "Start a new review" },
    ];
    expect(filterCommands(commands, "rev").map((c) => c.name)).toEqual([
      "review",
      "security-review",
      "boom:create-review",
      "clear",
    ]);
  });

  it("lists built-in and project commands, completes with Tab and runs with Enter", async () => {
    const { input, menu, run, load, type, names } = fixture([
      { name: "ship", description: "Ship the branch", hint: "[version]", source: "project" },
      { name: "diagram-design:doctor", description: "Run diagnostics", source: "diagram-design" },
    ]);
    type("/");
    expect(menu.open).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(names()).toContain("/diagram-design:doctor"));
    expect(input.getAttribute("aria-expanded")).toBe("true");

    type("/doc");
    expect(names()[0]).toBe("/doctor");
    menu.handleKey(key("ArrowDown"));
    expect(menu.el.querySelector('[aria-selected="true"]')?.textContent).toContain(
      "diagram-design:doctor",
    );
    expect(menu.handleKey(key("Tab"))).toBe(true);
    expect(input.value).toBe("/diagram-design:doctor ");
    expect(menu.open).toBe(false);
    expect(run).not.toHaveBeenCalled();

    type("/cle");
    menu.handleKey(key("Enter"));
    expect(input.value).toBe("/clear ");
    expect(run).toHaveBeenCalledTimes(1);

    type("/shi");
    menu.handleKey(key("Enter"));
    expect(input.value).toBe("/ship ");
    expect(run).toHaveBeenCalledTimes(1);

    type("/zzz");
    expect(menu.el.textContent).toBe("No command matches “/zzz”");
    expect(menu.handleKey(key("Escape"))).toBe(true);
    expect(menu.open).toBe(false);
    expect(menu.handleKey(key("Enter"))).toBe(false);
  });
});
