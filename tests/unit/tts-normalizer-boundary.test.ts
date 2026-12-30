/**
 * The rewrite for speech is a remote LLM call too, so it has to wait for the
 * boundary scan exactly like a remote voice does.
 *
 * `keryx` is replaced by a script that finds a secret when the text holds the
 * word SECRET, and that can also be told to fail.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG } from "../../config.ts";
import { resetBoundaryPolicyCache } from "../../utils/external-boundary-scan.ts";
import { synthesize } from "../../utils/tts.ts";
import { installFakeFetch, installNetworkGuard } from "../fixtures/fake-fetch.ts";

const LLM = "/chat/completions";
const settings = CONFIG as unknown as Record<string, unknown>;
const realWhich = Bun.which;
const saved = { path: process.env.PATH, key: settings.OPENROUTER_API_KEY, provider: settings.TTS_PROVIDER, scan: settings.EXTERNAL_BOUNDARY_SCAN_ENABLED, normalize: settings.TTS_LLM_NORMALIZE };
let dir: string;
let http: ReturnType<typeof installFakeFetch>["http"];
let restore: () => void;

function scanner(body: string): void {
  writeFileSync(join(dir, "keryx"), `#!/bin/bash\n${body}\n`);
  chmodSync(join(dir, "keryx"), 0o755);
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "helyx-scan-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  process.env.PATH = `${dir}:${saved.path}`;
  // Bun.which answers from the PATH the process started with.
  Bun.which = ((bin: string) => (bin === "keryx" ? join(dir, "keryx") : realWhich(bin))) as typeof Bun.which;
  settings.OPENROUTER_API_KEY = "test";
  settings.TTS_PROVIDER = "piper";
  settings.TTS_LLM_NORMALIZE = true;
  settings.EXTERNAL_BOUNDARY_SCAN_ENABLED = true;
  resetBoundaryPolicyCache();
  scanner(`if grep -q SECRET; then echo '{"gate":"fail","action":"block","findings":[]}'; else echo '{"gate":"pass","action":"allow","findings":[]}'; fi`);
  ({ http, restore } = installFakeFetch());
  http.program(LLM, { json: { choices: [{ message: { content: "The build is finished now." } }] } });
});

afterEach(() => {
  restore();
  installNetworkGuard();
  Bun.which = realWhich;
  process.env.PATH = saved.path;
  settings.OPENROUTER_API_KEY = saved.key;
  settings.TTS_PROVIDER = saved.provider;
  settings.TTS_LLM_NORMALIZE = saved.normalize;
  settings.EXTERNAL_BOUNDARY_SCAN_ENABLED = saved.scan;
  resetBoundaryPolicyCache();
});

/**
 * Requests that carried the reply. Not "all requests": in a full run another
 * file's late Telegram call can land in this file's fake.
 */
const carrying = (words: string) => http.requests.filter((r) => JSON.stringify(r.body ?? "").includes(words));

describe("rewriting a reply for speech, with a local voice", () => {
  test("clean text is sent to the LLM", async () => {
    await synthesize("The build finished without errors.");
    expect(http.count(LLM)).toBeGreaterThan(0);
    expect(carrying("build finished")).not.toEqual([]);
  });

  test("text with a finding is not sent anywhere", async () => {
    await synthesize("The password is SECRET, keep it here.");
    expect(carrying("SECRET")).toEqual([]);
  });

  test("text that could not be checked is not sent anywhere", async () => {
    scanner("echo broken; exit 1");
    await synthesize("The build finished without errors.");
    expect(carrying("build finished")).toEqual([]);
  });

  test("turning the check off turns it off here too", async () => {
    settings.EXTERNAL_BOUNDARY_SCAN_ENABLED = false;
    resetBoundaryPolicyCache();
    await synthesize("The password is SECRET, keep it here.");
    expect(http.count(LLM)).toBeGreaterThan(0);
  });
});
