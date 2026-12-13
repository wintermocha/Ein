import { PublicSetupError, SetupError } from "../config";
import { hasMemoryEngine, snifferJSON } from "./folders";

export function validateProjectRoots(projects: Record<string, { path: string }>): void {
  if (!hasMemoryEngine()) return;
  try {
    const merged = snifferJSON(["project", "list", "--ein-config-stdin"], process.cwd(), JSON.stringify({ projects }));
    if (Array.isArray(merged)) return;
  } catch (error) {
    if (!(error instanceof SetupError || error instanceof SyntaxError)) throw error;
  }
  throw new PublicSetupError("Sniffer와 Slack의 프로젝트 설정을 확인할 수 없습니다. 같은 폴더에 서로 다른 프로젝트 ID가 등록됐는지 확인하고 같은 ID를 사용하세요.");
}
