// Keep user preferences and profile paths, but never pass a caller's pane, agent identity
// or Slack credentials to Herdr: the panes it starts inherit its environment.
export function herdrEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:EIN|HOGU)_(?:APP|BOT)_TOKEN$/.test(key) && key !== "OMO_HERDR_AGENT_HINT" &&
    !/^HERDR_(?:ENV$|SESSION$|AGENT$|ACTION$|REATTACH_COMMAND$|HOOK_INPUT_FILE$|INTEGRATION_|(?:CLIENT_)?SOCKET_PATH$|(?:ACTIVE_)?(?:WORKSPACE|TAB|PANE)_|PLUGIN_|STARTUP_CWD$)/.test(key)
  ));
}
