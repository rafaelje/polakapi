use super::transcript::{ContextEntry, EntryKind};

// A short, factual digest of what a Claude session is working on, for the
// sidebar summary: the user's latest two prompts and the agent's steps after
// them, oldest first. File contents and tool output are left out; the prompts
// and the actions say what the work is about.

const MAX_STEPS: usize = 24;
const PROMPT_CHARS: usize = 400;
const TEXT_CHARS: usize = 240;
const DETAIL_CHARS: usize = 160;

pub fn recent_activity(entries: &[ContextEntry]) -> String {
    let prompts: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.kind == EntryKind::UserPrompt)
        .map(|(index, _)| index)
        .collect();
    let Some(&start) = prompts.iter().rev().nth(1).or(prompts.last()) else {
        return String::new();
    };
    let lines: Vec<(bool, String)> = entries[start..]
        .iter()
        .filter_map(|entry| match entry.kind {
            EntryKind::UserPrompt => Some((
                true,
                format!("User asked: {}", clip(&entry.preview, PROMPT_CHARS)),
            )),
            EntryKind::AssistantText => Some((
                false,
                format!("Agent said: {}", clip(&entry.preview, TEXT_CHARS)),
            )),
            EntryKind::ToolCall => Some((
                false,
                match entry.detail.as_deref() {
                    Some(detail) => {
                        format!("Agent ran {}: {}", entry.label, clip(detail, DETAIL_CHARS))
                    }
                    None => format!("Agent ran {}", entry.label),
                },
            )),
            _ => None,
        })
        .collect();
    // Keep every prompt and only the newest steps, so a long run stays short.
    let steps = lines.iter().filter(|(is_prompt, _)| !is_prompt).count();
    let mut seen = 0;
    lines
        .into_iter()
        .filter(|(is_prompt, _)| {
            if *is_prompt {
                return true;
            }
            seen += 1;
            seen + MAX_STEPS > steps
        })
        .map(|(_, line)| line)
        .collect::<Vec<_>>()
        .join("\n")
}

fn clip(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: EntryKind, label: &str, detail: Option<&str>, preview: &str) -> ContextEntry {
        ContextEntry {
            id: 0,
            kind,
            label: label.to_string(),
            detail: detail.map(str::to_string),
            timestamp: None,
            chars: preview.len(),
            est_tokens: 0,
            preview: preview.to_string(),
            truncated: false,
        }
    }

    #[test]
    fn digest_starts_at_the_previous_prompt_and_skips_tool_output() {
        let entries = vec![
            entry(EntryKind::UserPrompt, "user", None, "old task about react"),
            entry(
                EntryKind::ToolCall,
                "Bash",
                Some("wc -l resources/js/**/*.tsx"),
                "",
            ),
            entry(
                EntryKind::UserPrompt,
                "user",
                None,
                "cuenta las lineas de php",
            ),
            entry(
                EntryKind::ToolCall,
                "Bash",
                Some("find app -name '*.php' | xargs wc -l"),
                "",
            ),
            entry(EntryKind::ToolOutput, "Bash", None, "  12034 total"),
            entry(
                EntryKind::AssistantText,
                "assistant",
                None,
                "Hay 12034 líneas de PHP en app/.",
            ),
            entry(EntryKind::UserPrompt, "user", None, "y en tests?"),
        ];
        let digest = recent_activity(&entries);
        assert_eq!(
            digest,
            "User asked: cuenta las lineas de php\n\
             Agent ran Bash: find app -name '*.php' | xargs wc -l\n\
             Agent said: Hay 12034 líneas de PHP en app/.\n\
             User asked: y en tests?"
        );
    }

    #[test]
    fn keeps_prompts_and_only_the_newest_steps() {
        let mut entries = vec![entry(
            EntryKind::UserPrompt,
            "user",
            None,
            "refactor the parser",
        )];
        for i in 0..40 {
            entries.push(entry(
                EntryKind::ToolCall,
                "Edit",
                Some(&format!("file{i}.rs")),
                "",
            ));
        }
        let digest = recent_activity(&entries);
        let lines: Vec<&str> = digest.lines().collect();
        assert_eq!(lines[0], "User asked: refactor the parser");
        assert_eq!(lines.len(), MAX_STEPS + 1);
        assert_eq!(*lines.last().unwrap(), "Agent ran Edit: file39.rs");
        assert_eq!(lines[1], "Agent ran Edit: file16.rs");
    }

    #[test]
    fn empty_without_prompts() {
        assert_eq!(recent_activity(&[]), "");
    }
}
