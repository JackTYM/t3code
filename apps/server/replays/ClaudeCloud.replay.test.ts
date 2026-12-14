import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ClaudeCloudOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/ClaudeCloudAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("Claude Cloud replay fixtures", () => {
  itRunsReplayFixtures("claudeCloud", (input) =>
    runReplayFixture({ ...input, harness: ClaudeCloudOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
