import { expect, test } from "bun:test";
import { herdrEnvironment } from "../src/herdr/herdr-environment";

test("a herdr server started from another agent's pane keeps preferences but no pane or agent identity", () => {
  const env = herdrEnvironment({
    HOME: "/fictional/home", PATH: "/fictional/bin", HERDR_HOME: "/fictional/herdr", HERDR_CONFIG_PATH: "/fictional/herdr.toml",
    HERDR_AGENT: "pi", OMO_HERDR_AGENT_HINT: "pi", HERDR_ENV: "1", HERDR_SESSION: "default",
    HERDR_SOCKET_PATH: "/fictional/herdr.sock", HERDR_CLIENT_SOCKET_PATH: "/fictional/client.sock",
    HERDR_PANE_ID: "w1:p1", HERDR_PANE_RUNTIME_ID: "r1", HERDR_ACTIVE_PANE_CWD: "/fictional", HERDR_WORKSPACE_ID: "w1",
    HERDR_TAB_ID: "w1:t1", HERDR_PLUGIN_ID: "plugin", HERDR_STARTUP_CWD: "/fictional", HERDR_ACTION: "action",
    HERDR_REATTACH_COMMAND: "herdr attach", HERDR_HOOK_INPUT_FILE: "/fictional/hook.json",
    HERDR_INTEGRATION_ID: "pi", HERDR_INTEGRATION_VERSION: "1",
    EIN_APP_TOKEN: "xapp-fixture", EIN_BOT_TOKEN: "xoxb-fixture", HOGU_APP_TOKEN: "xapp-fixture", HOGU_BOT_TOKEN: "xoxb-fixture",
  });
  expect(env).toEqual({
    HOME: "/fictional/home", PATH: "/fictional/bin", HERDR_HOME: "/fictional/herdr", HERDR_CONFIG_PATH: "/fictional/herdr.toml",
  });
});
