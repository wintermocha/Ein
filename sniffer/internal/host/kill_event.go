package host

import "encoding/json"

// PreToolCommand extracts only the pending shell tool's command. It is kept
// separate from the recall Event so shell input cannot be posted to the worker.
func PreToolCommand(host string, raw []byte) (string, bool) {
	if len(raw) > MaxEventBytes {
		return "", false
	}
	var event struct {
		Name  string `json:"hook_event_name"`
		Tool  string `json:"tool_name"`
		Input struct {
			Command string `json:"command"`
		} `json:"tool_input"`
		AGYEvent string `json:"hookEventName"`
		ToolCall struct {
			Name string `json:"name"`
			Args struct {
				Command string `json:"CommandLine"`
			} `json:"args"`
		} `json:"toolCall"`
	}
	if err := json.Unmarshal(raw, &event); err != nil {
		return "", false
	}
	switch host {
	case "claude", "codex":
		if event.Name == "PreToolUse" && event.Tool == "Bash" {
			return event.Input.Command, true
		}
	case "agy":
		if event.AGYEvent == "PreToolUse" {
			if event.ToolCall.Name == "run_command" {
				return event.ToolCall.Args.Command, true
			}
			return "", true
		}
	}
	return "", false
}
