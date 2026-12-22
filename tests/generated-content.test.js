import test from "node:test";
import assert from "node:assert/strict";
import { checkGeneratedContent } from "../src/gaplist/lib/generated-content.js";

const album = {
  artist: "Sample Artist",
  title: "Only Twenty Four",
  description: "https://www.qobuz.com/us-en/album/only-twenty-four/abc123",
};

test("a stopped generated-content check is retried on the next search", async () => {
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (_url, options) => {
    fetches += 1;
    if (fetches === 1) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 30_000);
        const stop = () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
        };
        if (options?.signal?.aborted) stop();
        else options?.signal?.addEventListener("abort", stop, { once: true });
      });
    }
    return {
      ok: false,
      status: 404,
      text: async () => "",
      json: async () => ({}),
    };
  };
  try {
    const controller = new AbortController();
    const first = checkGeneratedContent(album, controller.signal);
    await waitFor(() => fetches === 1);
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });

    const second = await checkGeneratedContent(album, new AbortController().signal);
    assert.equal(second.matched, false);
    assert.equal(fetches >= 2, true);
  } finally {
    globalThis.fetch = original;
  }
});

async function waitFor(ready) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The store check did not start.");
}
