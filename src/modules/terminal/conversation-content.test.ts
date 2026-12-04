import { describe, expect, it } from "vitest";
import { renderConversationText, renderMarkdown } from "./conversation-content";

const full = (text: string) => {
  const article = document.createElement("article");
  article.append(renderConversationText(text, true));
  return article.innerHTML;
};

describe("renderMarkdown", () => {
  it("renders like a full render while reusing the blocks a stream leaves untouched", () => {
    const article = document.createElement("article");
    const steps = [
      "# Plan",
      "# Plan\n\nFirst we read",
      "# Plan\n\nFirst we read the file.\n\n- one",
      "# Plan\n\nFirst we read the file.\n\n- one\n- two with **bold**",
      "# Plan\n\nFirst we read the file.\n\n1. one\n2. two",
      "# Plan\n\nFirst we read the file.\n\n```ts\nconst a = 1;\n```\n\nDone.",
      "Rewritten from scratch.",
    ];
    let heading: Element | null = null;
    let paragraph: Element | null = null;
    let item: Element | null = null;
    for (const [index, text] of steps.entries()) {
      renderMarkdown(article, text);
      expect(article.innerHTML).toBe(full(text));
      if (index === 1) [heading, paragraph] = [article.children[0], article.children[1]];
      if (index === 2) item = article.querySelector("li");
      if (index === 3) {
        expect(article.children[0]).toBe(heading);
        expect(article.children[1]).toBe(paragraph);
        expect(article.querySelector("li")).toBe(item);
      }
    }
  });
});
