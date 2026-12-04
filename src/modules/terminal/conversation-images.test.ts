import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("../../shared/tauri/invoke", () => ({ invoke }));

const { activityElement } = await import("./conversation-activity");
const { imageStrip, mentionedImages, PREVIEW_EVENT, splitImages } =
  await import("./conversation-images");

const shot = "/Users/me/.claude/projects/app/s1/tool-results/mcp-mobile-mcp-blob-17.jpg";
const marker = `[Image: source: ${shot}]`;

describe("conversation images", () => {
  beforeEach(() => {
    invoke.mockReset();
    URL.createObjectURL = vi.fn(() => "blob:shot");
  });

  it("lifts image source markers out of the text once per path", () => {
    expect(splitImages(`[Image #3] look at this\n\n${marker}\n\n${marker}`)).toEqual({
      text: "[Image #3] look at this",
      paths: [shot],
    });
    expect(splitImages("[Image: source: /tmp/notes.txt]").paths).toEqual([]);
  });

  it("keeps a tool's screenshot visible below its collapsed row and previews it on click", async () => {
    invoke.mockResolvedValue(new ArrayBuffer(4));
    const turn = {
      role: "tool" as const,
      text: "mcp__mobile-mcp__mobile_take_screenshot",
      callId: "a",
      detail: "{}",
      output: "Screenshot is 471x1024.\n\n" + marker,
    };
    const row = activityElement(turn);
    const details = row.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("pre:last-of-type")?.textContent).toBe("Screenshot is 471x1024.");
    const button = row.querySelector<HTMLButtonElement>(":scope > .conversation-shots button")!;
    await vi.waitFor(() => expect(button.querySelector("img")?.src).toBe("blob:shot"));
    expect(invoke).toHaveBeenCalledWith("read_dropped_image", { path: shot }, expect.anything());
    const opened = vi.fn();
    row.addEventListener(PREVIEW_EVENT, (event) => {
      opened((event as CustomEvent<unknown>).detail);
    });
    button.click();
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ path: shot, url: "blob:shot" }));
  });

  it("says when the image file is gone instead of showing a broken picture", async () => {
    invoke.mockRejectedValue(new Error("missing"));
    const row = activityElement({
      role: "tool-result",
      text: "[Image: source: /tmp/cleaned-up/gone.png]",
    });
    const button = row.querySelector<HTMLButtonElement>(".conversation-shot")!;
    await vi.waitFor(() => expect(button.disabled).toBe(true));
    expect(button.textContent).toBe("gone.png is no longer available");
    expect(button.querySelector("img")).toBeNull();
  });

  it("finds image files an agent names in its reply, absolute or relative to the project", () => {
    const dir = "/private/tmp/claude-501/app/813ebc82/scratchpad/shots";
    const reply = [
      "Las capturas están en:",
      "",
      `${dir}/01.png: Packs`,
      `${dir}/02-vault.png: Vault`,
      `See [the profile](shots/03-profile.png) and \`docs/logo.svg\`.`,
      "Not https://example.com/hero.png nor notes.txt or ../outside.png.",
    ].join("\n");
    expect(mentionedImages(reply)).toEqual([
      `${dir}/01.png`,
      `${dir}/02-vault.png`,
      "shots/03-profile.png",
      "docs/logo.svg",
    ]);
  });

  it("shows named images that exist, resolves relative ones, and silently drops the rest", async () => {
    invoke.mockImplementation((_command: string, args: { path: string }) =>
      args.path.includes("missing")
        ? Promise.reject(new Error("missing"))
        : Promise.resolve(new ArrayBuffer(4)),
    );
    const locate = vi.fn((path: string) =>
      Promise.resolve(path === "shots/03.png" ? "/repo/shots/03.png" : null),
    );
    const strip = imageStrip(
      [
        { path: "/tmp/shots/01-named.png", mentioned: true },
        { path: "/tmp/missing.png", mentioned: true },
        { path: "shots/03.png", mentioned: true },
        { path: "shots/nowhere.png", mentioned: true },
      ],
      locate,
    );
    await vi.waitFor(() => expect(strip.querySelectorAll(".conversation-shot")).toHaveLength(2));
    await vi.waitFor(() => expect(strip.querySelector(".is-pending")).toBeNull());
    expect(
      [...strip.querySelectorAll(".conversation-shot-name")].map((el) => el.textContent),
    ).toEqual(["01-named.png", "03.png"]);
    expect(strip.lastElementChild?.getAttribute("title")).toBe("/repo/shots/03.png");
    expect(strip.textContent).not.toContain("no longer available");

    const gone = imageStrip([{ path: "/tmp/missing-too.png", mentioned: true }]);
    await vi.waitFor(() => expect(gone.hidden).toBe(true));
  });

  it("previews an HTML diagram the agent writes, under the always-visible row", async () => {
    invoke.mockResolvedValue('<html><body><svg viewBox="0 0 800 400"><rect/></svg></body></html>');
    const row = activityElement({
      role: "tool",
      text: "Write",
      callId: "w",
      detail: JSON.stringify({ file_path: "/repo/docs/architecture.html", content: "<html>" }),
      output: "File created successfully",
    });
    const preview = row.querySelector<HTMLButtonElement>(
      ":scope > .conversation-shots .is-diagram",
    )!;
    await vi.waitFor(() =>
      expect(preview.querySelector("img")?.src).toMatch(
        /^data:image\/svg\+xml;charset=utf-8,%3Csvg/,
      ),
    );
    expect(invoke).toHaveBeenCalledWith(
      "read_preview_html",
      { path: "/repo/docs/architecture.html" },
      expect.anything(),
    );
    expect(preview.textContent).toBe("architecture.html");
    expect(mentionedImages("Saved to docs/flow.html and /tmp/app/index.htm")).toEqual([
      "/tmp/app/index.htm",
      "docs/flow.html",
    ]);
  });
});
