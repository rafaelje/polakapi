import { describe, expect, it } from "vitest";
import { cliLogo, hasCliLogo, setCliLabel } from "./cli-logos";

describe("cli logos", () => {
  it("has a mark for the local terminal and every agent CLI", () => {
    for (const id of ["shell", "claude", "codex", "cursor", "gemini", "opencode"]) {
      const logo = cliLogo(id);
      expect(logo?.tagName.toLowerCase()).toBe("svg");
      expect(logo?.getAttribute("aria-hidden")).toBe("true");
      expect(logo?.querySelector("path")).not.toBeNull();
    }
    expect(hasCliLogo("unknown")).toBe(false);
    expect(cliLogo("unknown")).toBeNull();
  });

  it("gives every copy its own gradient ids", () => {
    const first = cliLogo("gemini")!;
    const second = cliLogo("gemini")!;
    const firstId = first.querySelector("linearGradient")!.id;
    const secondId = second.querySelector("linearGradient")!.id;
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
