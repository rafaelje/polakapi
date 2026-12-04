import { describe, expect, it } from "vitest";
import { diagramSvg } from "./conversation-diagram";

const page = (body: string, css = "") =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`;

describe("diagram previews", () => {
  it("turns a generated diagram page into a standalone picture on its own paper", () => {
    const svg = diagramSvg(
      page(
        `<svg viewBox="0 0 24 24"><path d="M1 1"/></svg>
         <svg viewBox="10 20 1000 600" role="img"><title>Flow</title><rect class="node" x="40" y="40" width="80" height="40" onclick="alert(1)"/><script>alert(1)</script></svg>`,
        ":root { --color-paper: #f5f5f5; } body { margin: 0; background: var(--color-paper); } .node { fill: #2d3142; }",
      ),
    )!;
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    expect(doc.querySelector("parsererror")).toBeNull();
    const root = doc.documentElement;
    expect(root.getAttribute("viewBox")).toBe("10 20 1000 600");
    expect([root.getAttribute("width"), root.getAttribute("height")]).toEqual(["1000", "600"]);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("style")?.textContent).toContain(".node { fill: #2d3142; }");
    const paper = root.querySelector("rect")!;
    expect(paper.getAttribute("style")).toBe("fill: var(--color-paper)");
    expect([paper.getAttribute("x"), paper.getAttribute("y")]).toEqual(["10", "20"]);
    expect(root.querySelector("title")?.textContent).toBe("Flow");
  });

  it("ignores pages whose only drawings are icons", () => {
    expect(diagramSvg(page('<svg viewBox="0 0 24 24"></svg><p>App</p>'))).toBeNull();
    expect(diagramSvg(page("<p>No drawing</p>"))).toBeNull();
  });
});
