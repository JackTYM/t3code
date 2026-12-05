import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useAssetFileShare } from "../files/useAssetFileShare";
import { fileChipShareSource, type FileChipTarget } from "./fileChipMenu";

export function useFileChipShare(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sourceIdentifier: string,
) {
  const share = useAssetFileShare(environmentId);
  return (target: FileChipTarget) => {
    const source = fileChipShareSource(target, threadId);
    if (source) share(source, sourceIdentifier);
  };
}
