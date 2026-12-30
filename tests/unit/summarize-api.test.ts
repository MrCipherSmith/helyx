import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CONFIG } from "../../config.ts";
import { generateBackground, summarizeConversation } from "../../claude/client.ts";
import { rememberSmart } from "../../memory/long-term.ts";
import { sql } from "../../memory/db.ts";
import { resetBoundaryPolicyCache } from "../../utils/external-boundary-scan.ts";
import { installFakeFetch, type FakeFetch } from "../fixtures/fake-fetch.ts";
import { installPassingScanner } from "../fixtures/fake-scanner.ts";
import { TEST_DATABASE_ENV } from "../preload.ts";

const API = "summaries.example/v1/chat/completions";
const LOCAL = "/api/chat";
const config = CONFIG as unknown as Record<string, unknown>;
const KEYS = ["SUMMARIZE_API_KEY", "SUMMARIZE_API_MODEL", "SUMMARIZE_API_BASE_URL", "SUMMARIZE_MODEL", "ANTHROPIC_API_KEY", "GOOGLE_AI_API_KEY", "OPENROUTER_API_KEY"];

let http: FakeFetch;
let undo: (() => void)[];

beforeEach(() => {
  const saved = Object.fromEntries(KEYS.map((k) => [k, config[k]]));
  const fetch = installFakeFetch();
  http = fetch.http;
  undo = [fetch.restore, () => Object.assign(config, saved), resetBoundaryPolicyCache];
  resetBoundaryPolicyCache();
  Object.assign(config, {
    SUMMARIZE_API_KEY: "test-key", SUMMARIZE_API_MODEL: "vendor/model", SUMMARIZE_API_BASE_URL: "https://summaries.example/v1/",
    SUMMARIZE_MODEL: "local", ANTHROPIC_API_KEY: "", GOOGLE_AI_API_KEY: "", OPENROUTER_API_KEY: "",
  });
});
afterEach(() => { for (const f of undo.reverse()) f(); });

/** No keryx: the scan cannot run, and nothing may be sent. */
function noScanner() {
  const real = Bun.which;
  (Bun as { which: unknown }).which = () => null;
  undo.push(() => { (Bun as { which: unknown }).which = real; });
}
const scanPasses = () => { undo.push(installPassingScanner().restore); };

const answer = (content: string) => ({ json: { choices: [{ message: { content } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } });
const local = (content: string) => ({ json: { message: { content } } });
const talk = [{ role: "user", content: "hello" }];

describe("summaries through the API", () => {
  test("the API answers first, fenced JSON included, and the local model is not asked", async () => {
    scanPasses();
    http.program(API, answer('```json\n{"summary":"from api","facts":["f"]}\n```'));
    expect(await summarizeConversation(talk)).toEqual({ summary: "from api", facts: ["f"] });
    expect(http.count(LOCAL)).toBe(0);
  });

  for (const [name, response] of [
    ["an HTTP error", { status: 500, json: {} }],
    ["an error inside a 200", { json: { error: { message: "upstream" } } }],
    ["an answer that is not JSON", answer("sorry")],
  ] as const) {
    test(`${name} falls back to the local model`, async () => {
      scanPasses();
      http.program(API, response);
      http.program(LOCAL, local('{"summary":"local","facts":[]}'));
      expect((await summarizeConversation(talk)).summary).toBe("local");
    });
  }

  test("text the scan does not clear never reaches the API", async () => {
    noScanner();
    http.program(LOCAL, local('{"summary":"local","facts":[]}'));
    expect((await summarizeConversation(talk)).summary).toBe("local");
    expect(http.count(API)).toBe(0);
  });

  test("work summaries and facts take the same route", async () => {
    scanPasses();
    http.program(API, answer("[DECISIONS]"));
    expect(await generateBackground("p", "s", "work-summary")).toBe("[DECISIONS]");
  });
});

describe.skipIf(!process.env[TEST_DATABASE_ENV])("memory reconciliation without an Anthropic key", () => {
  let project: string;
  let firstId: number;

  beforeEach(async () => {
    project = `/p/${crypto.randomUUID()}`;
    http.program("/api/embed", { json: { embeddings: [Array.from({ length: 768 }, () => 0.1)] } });
    firstId = (await rememberSmart({ source: "api", type: "fact", content: "uses PostgreSQL", projectPath: project })).id;
  });

  const save = () => rememberSmart({ source: "api", type: "fact", content: "uses PostgreSQL 16", projectPath: project });
  const stored = async () =>
    (await sql`SELECT content FROM memories WHERE project_path = ${project} ORDER BY id`).map((r) => r.content);

  test("the API decides, and a similar memory is merged instead of duplicated", async () => {
    scanPasses();
    http.program(API, answer(`UPDATE id=${firstId} content="uses PostgreSQL 16"`));
    expect((await save()).action).toBe("updated");
    expect(await stored()).toEqual(["uses PostgreSQL 16"]);
  });

  test("a made-up id deletes nothing", async () => {
    scanPasses();
    const other = await rememberSmart({ source: "api", type: "fact", content: "elsewhere", projectPath: `${project}-other` });
    http.program(API, answer(`DELETE id=${other.id}`));
    expect((await save()).action).toBe("added");
    expect((await sql`SELECT 1 FROM memories WHERE id = ${other.id}`).length).toBe(1);
  });

  test("with no remote model at all the memory is still saved", async () => {
    config.SUMMARIZE_API_KEY = "";
    expect((await save()).action).toBe("added");
    expect(await stored()).toHaveLength(2);
  });
});
