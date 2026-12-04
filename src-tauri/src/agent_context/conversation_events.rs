use serde::Serialize;
use serde_json::Value;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub role: &'static str,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub failed: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub commentary: bool,
}

impl Message {
    fn new(role: &'static str, text: &str) -> Self {
        Self {
            role,
            text: text.into(),
            detail: None,
            call_id: None,
            failed: false,
            commentary: false,
        }
    }
}

fn text_blocks(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| {
            matches!(
                b["type"].as_str(),
                Some("text" | "input_text" | "output_text")
            )
        })
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn clipped(text: &str) -> String {
    let mut chars = text.chars();
    let mut value: String = chars.by_ref().take(16_384).collect();
    if chars.next().is_some() {
        value.push_str("\n… (truncated)");
    }
    value
}

fn call(name: &str, args: &Value, id: &Value) -> Message {
    let mut msg = Message::new("tool", name);
    let detail = match args.as_str() {
        Some(raw) => serde_json::from_str::<Value>(raw)
            .ok()
            .map(|v| serde_json::to_string_pretty(&v).unwrap_or_default())
            .unwrap_or_else(|| raw.to_owned()),
        None => serde_json::to_string_pretty(args).unwrap_or_default(),
    };
    msg.detail = Some(clipped(&detail));
    msg.call_id = id.as_str().map(str::to_owned);
    msg
}

fn result(content: &Value, id: &Value, failed: bool) -> Message {
    let mut msg = Message::new("tool-result", &clipped(&text_blocks(content)));
    msg.call_id = id.as_str().map(str::to_owned);
    msg.failed = failed;
    msg
}

pub(super) fn claude(record: &Value, out: &mut Vec<Message>) {
    let role = match record["type"].as_str() {
        Some("user") => "user",
        Some("assistant") => "assistant",
        _ => return,
    };
    if ["isMeta", "isSidechain", "isCompactSummary"]
        .iter()
        .any(|key| record[key].as_bool() == Some(true))
    {
        return;
    }
    let content = &record["message"]["content"];
    let mut text = String::new();
    let flush = |text: &mut String, out: &mut Vec<Message>| {
        let injected = role == "user"
            && [
                "<system-reminder>",
                "<local-command-",
                "<command-name>",
                "<command-message>",
                "<bash-input>",
                "<bash-stdout>",
                "<bash-stderr>",
                "[Request interrupted by user",
            ]
            .iter()
            .any(|prefix| text.starts_with(prefix));
        if !text.is_empty() && !injected {
            out.push(Message::new(role, text));
        }
        text.clear();
    };
    if let Some(s) = content.as_str() {
        text.push_str(s);
    }
    for block in content.as_array().into_iter().flatten() {
        let event = match block["type"].as_str() {
            Some("text") => {
                if let Some(s) = block["text"].as_str() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str(s);
                }
                continue;
            }
            Some("thinking") if role == "assistant" => block["thinking"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(|s| Message::new("reasoning", s)),
            Some("tool_use" | "server_tool_use") if role == "assistant" => block["name"]
                .as_str()
                .map(|name| call(name, &block["input"], &block["id"])),
            Some("tool_result") => Some(result(
                &block["content"],
                &block["tool_use_id"],
                block["is_error"].as_bool() == Some(true),
            )),
            _ => None,
        };
        if let Some(event) = event {
            flush(&mut text, out);
            out.push(event);
        }
    }
    flush(&mut text, out);
}

pub(super) fn codex(record: &Value, out: &mut Vec<Message>, user_event: &mut Option<String>) {
    let item = &record["payload"];
    if record["type"] == "event_msg" {
        let kind = item["type"].as_str().unwrap_or_default();
        let prompt = match kind {
            "user_message" => item["message"].as_str().unwrap_or_default().to_string(),
            "item_completed" if item["item"]["type"] == "UserMessage" => {
                text_blocks(&item["item"]["content"])
            }
            _ => return,
        };
        if !prompt.is_empty() && user_event.get_or_insert_with(|| kind.to_owned()) == kind {
            out.push(Message::new("user", &prompt));
        }
        return;
    }
    if record["type"] != "response_item" {
        return;
    }
    match item["type"].as_str() {
        Some("reasoning") => {
            let text = item["summary"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "summary_text")
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n\n");
            if !text.is_empty() {
                out.push(Message::new("reasoning", &text));
            }
        }
        Some("web_search_call") => {
            out.push(call("Web search", &item["action"], &item["id"]));
        }
        Some("function_call" | "custom_tool_call") => {
            if let Some(name) = item["name"].as_str() {
                out.push(call(
                    name,
                    item.get("arguments").unwrap_or(&item["input"]),
                    &item["call_id"],
                ));
            }
        }
        Some("function_call_output" | "custom_tool_call_output") => {
            let output = &item["output"];
            let failed = output
                .pointer("/metadata/exit_code")
                .and_then(Value::as_i64)
                .is_some_and(|c| c != 0)
                || output.as_str().is_some_and(|s| {
                    s.lines()
                        .take_while(|line| !matches!(*line, "Output:" | "Final output:"))
                        .filter_map(|line| line.strip_prefix("Process exited with code "))
                        .any(|code| code.trim().parse::<i32>().is_ok_and(|c| c != 0))
                });
            out.push(result(
                output.get("content").unwrap_or(output),
                &item["call_id"],
                failed,
            ));
        }
        Some("message") => {
            let text = text_blocks(&item["content"]);
            if text.is_empty() {
                return;
            }
            if item["role"] == "assistant" {
                let mut message = Message::new("assistant", &text);
                message.commentary = item["phase"] == "commentary";
                out.push(message);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preserves_public_claude_activity_in_block_order_and_pairs_parallel_results_by_id() {
        let mut turns = Vec::new();
        claude(
            &json!({"type":"assistant","message":{"content":[
                {"type":"thinking","thinking":"Checking the note.","signature":"omitted"},
                {"type":"redacted_thinking","data":"omitted"},
                {"type":"text","text":"I’ll check both files."},
                {"type":"tool_use","id":"a","name":"Read","input":{"file_path":"a.txt"}},
                {"type":"tool_use","id":"b","name":"Read","input":{"file_path":"b.txt"}}
            ]}}),
            &mut turns,
        );
        claude(
            &json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"b","is_error":true,"content":[{"type":"text","text":"File missing"}]},
                {"type":"tool_result","tool_use_id":"a","content":"green"}
            ]}}),
            &mut turns,
        );
        assert_eq!(
            turns.iter().map(|e| e.role).collect::<Vec<_>>(),
            [
                "reasoning",
                "assistant",
                "tool",
                "tool",
                "tool-result",
                "tool-result"
            ]
        );
        assert_eq!(turns[0].text, "Checking the note.");
        assert_eq!(turns[4].call_id.as_deref(), Some("b"));
        assert!(turns[4].failed);
        assert_eq!(turns[5].text, "green");
        assert!(!serde_json::to_string(&turns).unwrap().contains("omitted"));
    }

    #[test]
    fn reads_codex_summary_calls_and_outputs_once_across_event_formats() {
        let mut turns = Vec::new();
        let mut dialect = None;
        for (kind, payload) in [
            (
                "event_msg",
                json!({"type":"user_message","message":"Read the note"}),
            ),
            (
                "event_msg",
                json!({"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"Read the note"}]}}),
            ),
            (
                "response_item",
                json!({"type":"reasoning","summary":[{"type":"summary_text","text":"Checking the note"}],"content":[{"text":"omitted"}],"encrypted_content":"omitted"}),
            ),
            (
                "response_item",
                json!({"type":"function_call","call_id":"a","name":"exec_command","arguments":"{\"cmd\":\"cat note.txt\"}"}),
            ),
            (
                "event_msg",
                json!({"type":"item_completed","item":{"type":"CommandExecution","id":"a"}}),
            ),
            (
                "response_item",
                json!({"type":"function_call_output","call_id":"a","output":"Process exited with code 1\nOutput:\nNot found"}),
            ),
            (
                "response_item",
                json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"The file is missing."}]}),
            ),
        ] {
            codex(
                &json!({"type":kind,"payload":payload}),
                &mut turns,
                &mut dialect,
            );
        }
        assert_eq!(
            turns.iter().map(|e| e.role).collect::<Vec<_>>(),
            ["user", "reasoning", "tool", "tool-result", "assistant"]
        );
        assert!(turns[3].failed);
        assert_eq!(turns[2].call_id, turns[3].call_id);
        assert!(!serde_json::to_string(&turns).unwrap().contains("omitted"));
    }
}
