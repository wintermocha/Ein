package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"ein.local/sniffer/internal/config"
	"ein.local/sniffer/internal/host"
	"ein.local/sniffer/internal/worker"
)

func (a app) hook(args []string) error {
	started := time.Now()
	if len(args) == 0 {
		return errors.New("hook host required")
	}
	h, err := host.Canonical(args[0])
	if err != nil {
		return err
	}
	f := a.flags("hook")
	name := f.String("event", "", "known event name")
	if err = parse(f, args[1:]); err != nil {
		return err
	}
	neutral := "{}\n"
	// agy requires a PreToolUse decision. "allow" delegates to the next hook or
	// the default permission policy; only "auto_approve" would skip a prompt.
	if h == "agy" && *name == "PreToolUse" {
		neutral = "{\"decision\":\"allow\"}\n"
	}
	fail := func(reason string) error {
		fmt.Fprintln(a.err, "sniffer hook:", reason)
		_, e := io.WriteString(a.out, neutral)
		return e
	}
	raw, err := io.ReadAll(io.LimitReader(a.in, host.MaxEventBytes+1))
	if err != nil {
		return fail("cannot read host event")
	}
	if *name != "" {
		raw, err = host.WithEventName(raw, *name)
		if err != nil {
			return fail("invalid host event")
		}
	}
	if command, preTool := host.PreToolCommand(h, raw); preTool {
		reason, guardErr := host.KillDenial(context.Background(), command)
		if guardErr != nil {
			fmt.Fprintln(a.err, "sniffer hook: process check skipped:", guardErr)
		}
		if reason != "" {
			return a.denyKill(h, reason)
		}
		if h != "codex" {
			_, err := io.WriteString(a.out, neutral)
			return err
		}
	}

	// The process check works without recall. Recall remains launcher-only, never
	// runs inside the memory agent, and must not cross the delegated memory boundary.
	policy := os.Getenv(delegationEnv)
	if os.Getenv("EIN_SNIFFER_RUN_ID") == "" || os.Getenv("EIN_SNIFFER_ROLE") == "memory-agent" ||
		policy != "" && (policy != "assigned" || !validBindingID(os.Getenv(expectedProjectEnv))) {
		_, err := io.WriteString(a.out, neutral)
		return err
	}
	event, err := host.Decode(h, raw)
	if err != nil {
		return fail("unsupported or invalid host event")
	}
	if event.EventID == "" {
		event.EventID = worker.RandomID()
	}
	c, err := config.Load(a.paths)
	if err != nil {
		return fail("recall configuration unavailable")
	}
	ctx, cancel := context.WithDeadline(context.Background(), started.Add(worker.EventBudget(h, event, c.Recall.WaitMillis)))
	defer cancel()
	client, err := worker.ClientFromEnv()
	if err != nil {
		return fail("worker unavailable")
	}
	var response worker.Response
	if err = client.Post(ctx, "/v1/event", event, &response); err != nil && ctx.Err() == nil {
		return fail("recall unavailable")
	}
	if ctx.Err() != nil {
		response = worker.Response{}
	}
	hookContext := response.Context
	if (h == "codex" && event.Name == "SessionStart") || (h == "agy" && event.Name == "PreInvocation") {
		hookContext = strings.TrimSpace(delegationGuide + "\n\n" + hookContext)
	}
	b, err := host.Encode(h, event.Name, hookContext, response.Notice)
	if err != nil {
		return fail("invalid adapter output")
	}
	_, writeErr := a.out.Write(b)
	if response.DeliveryID != "" {
		outcome := "emitted"
		if writeErr != nil {
			outcome = "uncertain"
		}
		var ignored any
		_ = client.Post(ctx, "/v1/ack", worker.Ack{ConversationID: response.ConversationID, Epoch: response.Epoch, DeliveryID: response.DeliveryID, Outcome: outcome}, &ignored)
	}
	return writeErr
}

func (a app) denyKill(h, reason string) error {
	switch h {
	case "claude":
		return a.json(map[string]string{"deny": reason})
	case "codex":
		return a.json(map[string]any{"hookSpecificOutput": map[string]string{
			"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason,
		}})
	case "agy":
		return a.json(map[string]string{"decision": "deny", "reason": reason})
	default:
		return fmt.Errorf("invalid kill guard host %q", h)
	}
}
