import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function isolateLessonEnvironment(directory: string): () => void {
  const { EIN_HOME, EIN_CONFIG } = process.env;
  process.env.EIN_HOME = directory;
  process.env.EIN_CONFIG = join(directory, "config.json");
  return () => {
    if (EIN_HOME === undefined) delete process.env.EIN_HOME;
    else process.env.EIN_HOME = EIN_HOME;
    if (EIN_CONFIG === undefined) delete process.env.EIN_CONFIG;
    else process.env.EIN_CONFIG = EIN_CONFIG;
  };
}

export function installLessonRecorder(directory: string, exitCode: 0 | 1 = 0): string {
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "sniffer"), `#!/bin/sh
set -eu
[ "$#" -eq 5 ] && [ "$1 $2 $3 $4" = 'memory lessons record --project' ] || exit 2
printf '%s\\n' "$5" > "$EIN_HOME/lesson.json"
/bin/cat >> "$EIN_HOME/lesson.json"
exit ${exitCode}
`, { mode: 0o700 });
  return join(directory, "lesson.json");
}
