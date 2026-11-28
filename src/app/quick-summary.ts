// Instant, local label for a terminal while its AI summary is on the way: the
// last thing the user asked an agent (Claude `>`, Codex `›`, `❯` prompts) or
// the last command typed in a shell. No model call, so it shows right away.

const MAX_CHARS = 60;
const AGENT_PROMPT = /^\s*(?:>|›|❯)\s+(\S.{2,})$/;
const SHELL_COMMAND = /(?:^|\s)[$%#❯]\s+(\S.*)$/;
// Claude Code shows example prompts in its empty input box.
const PLACEHOLDER = /^Try "/;

export function quickSummary(cliId: string, screen: string): string | null {
  const lines = screen
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (cliId === "shell") {
      const match = SHELL_COMMAND.exec(line);
      if (match) return clip(match[1]);
      continue;
    }
    const match = AGENT_PROMPT.exec(line);
    if (match && !PLACEHOLDER.test(match[1])) return clip(match[1]);
  }
  return null;
}

function clip(text: string): string | null {
  const clean = text.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!clean) return null;
  return clean.length > MAX_CHARS ? `${clean.slice(0, MAX_CHARS - 1).trimEnd()}…` : clean;
}
