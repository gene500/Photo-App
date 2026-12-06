import { afterEach, vi } from "vitest";
import { cleanup, configure } from "@testing-library/react";

// findBy*/waitFor give up after 1 s by default, which fails correct-but-slow tests on a busy machine or CI runner.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
});

// No test may call the real breach-check service (a common test password such as "correct-horse" is genuinely listed there).
// Same behavior as fake mode: only the fixed test password counts as breached. The module's own tests build clients with createPwnedClient.
vi.mock("@/server/external/pwned-passwords", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/external/pwned-passwords")>();
  return { ...actual, isBreachedPassword: async (password: string) => password === actual.FAKE_BREACHED_PASSWORD };
});
