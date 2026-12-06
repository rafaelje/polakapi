import { describe, expect, it } from "vitest";
import { cliLogo, hasCliLogo, setCliLabel } from "./cli-logos";

describe("cli logos", () => {
  it("has a mark for the local terminal and every agent CLI", () => {
    for (const id of ["shell", "claude", "codex", "cursor", "agy", "opencode"]) {
      const logo = cliLogo(id);
      expect(logo?.tagName.toLowerCase()).toBe("svg");
      expect(logo?.getAttribute("aria-hidden")).toBe("true");
      expect(logo?.querySelector("path")).not.toBeNull();
    }
    expect(hasCliLogo("unknown")).toBe(false);
    expect(cliLogo("unknown")).toBeNull();
  });

  it("gives every copy its own definition ids", () => {
    const first = cliLogo("agy")!;
    const second = cliLogo("agy")!;
    const firstId = first.querySelector("[id]")!.id;
    const secondId = second.querySelector("[id]")!.id;
    expect(firstId).not.toBe(secondId);
    expect(first.innerHTML).toContain(`url(#${firstId})`);
  });

  it("puts the mark before the label and keeps the label as the text", () => {
    const el = document.createElement("button");
    setCliLabel(el, "claude", "Claude");
    expect(el.firstElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(el.textContent).toBe("Claude");

    setCliLabel(el, "unknown", "Other");
    expect(el.querySelector("svg")).toBeNull();
    expect(el.textContent).toBe("Other");
  });
});
