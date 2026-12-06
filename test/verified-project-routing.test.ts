import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, timestamp } from "./fixtures/dispatch";

test.each([
  { scope: "dedicated channel", text: "Update the release notes", bound: null, allowed: "web", selected: "api" },
  { scope: "bound thread", text: "Update the release notes", bound: "api", allowed: "api", selected: "web" },
  { scope: "directory hint", text: "Check ./docs/release", bound: null, allowed: "web", selected: "api" },
  { scope: "explicit override", text: "project:api review the release", bound: null, allowed: "api", selected: "web" },
])("holds an assignment outside the $scope before creating a verification task", async ({ text, bound, allowed, selected }) => {
  const dir = mkdtempSync(join(tmpdir(), "ein-project-scope-"));
  const file = join(dir, "state.sqlite");
  const projects = {
    web: { path: join(dir, "web"), channels: ["CWEB"] },
    api: { path: join(dir, "api"), channels: ["CAPI"] },
  };
  for (const project of Object.values(projects)) mkdirSync(project.path);
  const h = createHarness(async () => ({
    kind: "assign", project: selected,
    task: { goal: "Update the release notes", mode: "write", criteria: ["List the changes"], checks: [] },
  }), { file, verification: true, projects });
  try {
    const root = timestamp();
    if (bound) h.state.jobs.bindProject(JSON.stringify(["TTEST", "CWEB", root]), bound);
    h.send(text, { channel: "CWEB", ...(bound && { root }) });
    await h.dispatcher.idle();

    expect(h.state.jobs.get(1)).toMatchObject({ status: "held", project: allowed, reason: "Turn returned an unavailable project." });
    using db = new Database(file, { readonly: true });
    expect(db.query("SELECT id FROM verified_tasks").all()).toEqual([]);
    expect(h.settle()).toHaveLength(0);
  } finally {
    await h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
