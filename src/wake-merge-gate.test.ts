import { afterEach, describe, expect, it, vi } from "vitest";
import { gateDecisionMutation } from "./wake-merge-gate.js";
import { resolveWakeGrading } from "./wake-grading.js";
import { gradingFixture, GRADING_HEAD, GRADING_PR_URL as PR } from "./fixtures/wake-grading.js";
import type { WakeToolEvent } from "./wake-decision.js";

const exec = (command: string): WakeToolEvent => ({ toolName: "exec", params: { command } });
const query = (verb = "enqueuePullRequest", id = "PR_fixture101") =>
  `mutation { ${verb}(input: {pullRequestId: "${id}"}) {clientMutationId} }`;
const graph = (verb?: string) => exec(`gh api graphql -f 'query=${query(verb)}'`);
const approve = exec(`gh pr review ${PR} --approve --body 'Evidence: checked'`);
const mcp = (toolName: string, params = {}): WakeToolEvent => ({
  toolName, params: { owner: "fixture", repo: "repo", pullNumber: 101, ...params },
});
const actions = [
  approve,
  mcp("mcp__github__create_pull_request_review", { event: "APPROVE", body: "checked" }),
  mcp("mcp__github__pull_request_review_write", { method: "submit", event: "APPROVE" }),
];
const merges = [exec(`gh pr merge ${PR} --squash`), graph(), graph("mergePullRequest"),
  mcp("mcp__github__merge_pull_request"), mcp("mcp__github__enqueue_pull_request"),
  mcp("mcp__github__merge_pull_request_review", { event: "APPROVE" }),
  mcp("mcp__github__pull_request_write", { method: "merge" }),
  mcp("mcp__github__pull_request_write", { action: "enqueue" }),
  mcp("mcp__github__graphql", { query: query() })];
async function fixture() {
  const { pr, source } = gradingFixture();
  const block = await resolveWakeGrading(PR, source);
  return { pr, source, block, gate: (event: WakeToolEvent) => gateDecisionMutation(event, [block], source, "/usr/bin/gh") };
}

afterEach(() => vi.useRealTimers());
describe("decision-child merge-side permission boundary (#101)", () => {
  it.each(actions)("blocks without a ticket grading block: $toolName $params", async (event) => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation(event, undefined, source, "/usr/bin/gh")).toMatchObject({ block: true });
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(merges)("never authorizes wake merge/enqueue, even with a resolved block: $toolName", async (event) => {
    const { gate, source } = await fixture();
    source.pullRequest.mockClear();
    expect(await gate(event)).toMatchObject({ block: true, blockReason: expect.stringContaining("wake paths never merge or enqueue") });
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(actions)("blocks standing current-head CHANGES_REQUESTED: $toolName $params", async (event) => {
    const { pr, gate } = await fixture();
    pr.reviews.push({ reviewer: "imajin-jin", state: "CHANGES_REQUESTED", commitSha: GRADING_HEAD },
      { reviewer: "imajin-jin", state: "APPROVED", commitSha: GRADING_HEAD });
    expect(await gate(event)).toMatchObject({ block: true, blockReason: expect.stringContaining("stands") });
  });

  it.each(actions)("allows a freshly graded new head, even with an old-head change request: $toolName $params", async (event) => {
    const { pr, source } = gradingFixture();
    pr.reviews.push({ reviewer: "imajin-jin", state: "CHANGES_REQUESTED", commitSha: GRADING_HEAD });
    pr.headSha = "b".repeat(40);
    const block = await resolveWakeGrading(PR, source);
    expect((await gateDecisionMutation(event, [block], source, "/usr/bin/gh"))?.block).not.toBe(true);
  });

  it("prefixes CLI and MCP approval bodies with the exact epic/DECISION/head yardstick", async () => {
    const { gate } = await fixture();
    const marker = `Graded against: OUTCOME fixture/epics#82 · DECISION fixture/repo#101, fixture/epics#82 @ ${GRADING_HEAD}`;
    expect((await gate(approve))?.params?.command).toContain(`'${marker}\n\nEvidence: checked'`);
    const result = await gate(mcp("create_pull_request_review", { event: "APPROVE", body: "live evidence" }));
    expect(result?.params?.body).toBe(`${marker}\n\nlive evidence`);
  });

  it("does not let a later approval clear current-head changes; a foreign review does not veto", async () => {
    const { pr, gate } = await fixture();
    pr.reviews = [{ reviewer: "someone-else", state: "CHANGES_REQUESTED", commitSha: GRADING_HEAD }];
    expect((await gate(approve))?.block).not.toBe(true);
  });

  it.each(["stale-head", "lookup", "unresolved", "wrong-pr", "wrong-node"])("fails closed on %s", async (failure) => {
    const { pr, block, source, gate } = await fixture();
    if (failure === "stale-head") pr.headSha = "b".repeat(40);
    if (failure === "lookup") source.pullRequest.mockRejectedValue(new Error("private diagnostics"));
    if (failure === "unresolved") block.resolved = false;
    if (failure === "wrong-pr") block.url = PR + "1";
    if (failure === "wrong-node") pr.id = "PR_other";
    const result = await gate(approve);
    expect(result).toMatchObject({ block: true });
    expect(JSON.stringify(result)).not.toContain("private diagnostics");
  });

  it.each([
    `gh pr review 101 --approve`, `gh pr review ${PR} --approve --body-file /tmp/body`,
    `gh pr review ${PR} --approve --body=x -b y`, `gh pr review ${PR} --approve -bhidden`,
    `gh pr review ${PR} -abhidden`,
    `gh pr review ${PR} --approve --repo other/repo`, `gh pr review 101 --approve -R fixture/repo -R other/repo`,
    `gh pr merge ${PR}; gh pr merge https://github.com/other/repo/pull/2`,
    `gh pr merge ${PR}\ngh pr merge https://github.com/other/repo/pull/2`,
    `sh -c 'gh pr merge ${PR}'`, `gh pr merge $(cat /tmp/pr)`,
    `gh api graphql --input /tmp/mutation`, `gh api repos/fixture/repo/pulls/101/reviews -f event=APPROVE`,
    `gh api graphql --hostname evil.example -f 'query=${query()}'`,
    `gh api graphql -f 'query=${query("enqueuePullRequest", "PR_other")}'`,
    `gh api graphql -f 'query=${query()} ${query("mergePullRequest", "PR_other")}'`,
    `gh api graphql -f 'query=mutation { enqueuePullRequest(input: {pullRequestId: "PR_other", clientMutationId: "PR_fixture101"}) {clientMutationId} }'`,
  ])("refuses ambiguous targets, opaque inputs and shell programs: %s", async (command) => {
    const { gate } = await fixture();
    expect(await gate(exec(command))).toMatchObject({ block: true });
  });

  it("refuses env overrides and mismatched expected heads but supports explicit repo and configured CLI", async () => {
    const { gate } = await fixture();
    expect(await gate({ ...approve, params: { ...approve.params, env: {} } })).toMatchObject({ block: true });
    expect(await gate(exec(`gh pr merge ${PR} --match-head-commit ${"b".repeat(40)}`))).toMatchObject({ block: true });
    expect((await gate(exec(`gh pr review 101 --repo=fixture/repo -a --body=checked`)))?.block).not.toBe(true);
    expect((await gate(exec(`/usr/bin/gh pr review ${PR} --approve`)))?.block).not.toBe(true);
  });

  it("bounds live review lookup failures rather than waiting forever", async () => {
    const { source, gate } = await fixture();
    vi.useFakeTimers();
    source.pullRequest.mockReturnValue(new Promise(() => {}));
    const pending = gate(approve);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ block: true });
  });

  it("gates a configured CLI whose basename is not gh", async () => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation(exec(`/opt/github pr review ${PR} --approve`), undefined, source, "/opt/github"))
      .toMatchObject({ block: true });
  });

  it("leaves unrelated reads, non-approval reviews and non-wake tools alone", async () => {
    const { gate } = await fixture();
    for (const event of [exec(`gh pr view ${PR} --json headRefOid`), exec(`gh pr review ${PR} --request-changes`),
      mcp("create_pull_request_review", { event: "REQUEST_CHANGES" }), { toolName: "read", params: {} }]) {
      expect(gate(event)).toBeUndefined();
    }
  });
});

describe("curl/raw HTTP wake merge gate (#149)", () => {
  const api = "https://api.github.com";
  const merge = `${api}/repos/fixture/repo/pulls/101/merge`;
  const curlGraph = (document: string) =>
    `curl --request POST ${api}/graphql --data '${JSON.stringify({ query: document })}'`;
  const mutations = [
    `curl -X PUT ${merge}`,
    `curl --request PUT ${merge}`,
    `curl --request=PUT ${merge}`,
    curlGraph(query("mergePullRequest")),
    curlGraph(query("enqueuePullRequest")),
  ];
  const documents = [
    `query { viewer { login } } ${query("mergePullRequest")}`,
    `{ viewer { login } } ${query("enqueuePullRequest")}`,
    `query { viewer { login } } ${query("mergePullRequest").replace("mutation", "MUTATION")}`,
    `# comment\n${query("enqueuePullRequest")}`,
    `query { viewer { login } }\n# comment\n${query("mergePullRequest")}`,
    "query { viewer { ...Rule } } fragment Rule on User { mutation { login } }",
    "query { viewer { ...Rule } } fragment Rule on User { MUTATION { login } }",
    "query { viewer { login } }\n# mutation",
    "subscription { viewer { login } }",
    "query { viewer { login } } SUBSCRIPTION S { viewer { login } }",
  ];
  const inlineOptions = ["--data", "-d", "--data-raw", "--data-binary", "--json", "--data-ascii"];
  const fieldOptions = ["--data-urlencode", "-F", "--form", "--form-string"];
  const encodedOptions = ["-d", "--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode"];
  const endpointSuffixes = ["?x=1", "#frag", "?x=1#frag"];
  const separators = (option: string) => option.startsWith("--") ? [" ", "="] : [" ", "", "="];

  describe.each([
    { context: "without a ticket grading block", resolved: false },
    { context: "with a resolved ticket grading block", resolved: true },
  ])("$context", ({ resolved }) => {
    async function curlGate(command: string) {
      const { source, block } = await fixture();
      source.pullRequest.mockClear();
      const result = await gateDecisionMutation(exec(command), resolved ? [block] : undefined, source, "/usr/bin/gh");
      expect(source.pullRequest).not.toHaveBeenCalled();
      return result;
    }

    it.each(mutations)("refuses REST merge and GraphQL merge/enqueue: %s", async (command) => {
      expect(await curlGate(command)).toMatchObject({ block: true });
    });

    it.each([
      `wget --method=PUT ${merge}`,
      `/usr/bin/wget --method PUT ${merge}`,
      `wget --post-data='${JSON.stringify({ query: query("mergePullRequest") })}' ${api}/graphql`,
      `wget --body-data='${JSON.stringify({ query: query("enqueuePullRequest") })}' ${api}/graphql`,
      `wget --post-data='query=mut%61tion{mergePullRequest}' ${api}/graphql`,
      `wget --body-data='query=%73ubscription{viewer}' ${api}/graphql`,
      `wget --body-file=/tmp/body ${api}/graphql`,
      `wget --post-file=/tmp/body ${api}/graphql`,
      `wget --future-option=opaque ${merge}`,
      `curl -X POST '${api}/graphql?query=${encodeURIComponent(query())}'`,
      `curl -X PUT ${api}/repos/fixture/repo/pulls/101/%6Derge`,
      `node -e 'fetch("${merge}", {method: "PUT"})'`,
      `python3 -c 'requests.put("${merge}")'`,
      `http PUT ${merge}`,
      `sh -c 'wget --method=PUT ${merge}'`,
    ])("refuses alternate raw-HTTP merge routes: %s", async (command) => {
      expect(await curlGate(command)).toMatchObject({ block: true });
    });

    it.each(["mergePullRequest", "enqueuePullRequest"])("refuses GraphQL aliases for %s", async (verb) => {
      const document = `mutation { alias: ${verb}(input: {pullRequestId: "PR_fixture101"}) {clientMutationId} }`;
      expect(await curlGate(curlGraph(document))).toMatchObject({ block: true });
      expect(await curlGate(`wget --post-data='${JSON.stringify({ query: document })}' ${api}/graphql`))
        .toMatchObject({ block: true });
    });

    it.each([
      { url: merge, method: "PUT" },
      { url: `${api}/graphql`, method: "POST", body: JSON.stringify({ query: query() }) },
      { url: merge },
      { url: merge, method: "GET", headers: { "X-HTTP-Method-Override": "PUT" } },
      { url: `${api}/graphql`, method: "POST", body: { query: query() } },
      { url: `${api}/graphql`, method: "POST", body: "query=mut%61tion{x}" },
      { url: merge, method: "PUT", timeout: 10 },
      { code: `fetch("${merge}", {method: "PUT"})` },
    ])("refuses generic HTTP tool mutations: $url", async (params) => {
      const { source, block } = await fixture();
      source.pullRequest.mockClear();
      expect(await gateDecisionMutation({ toolName: "http_request", params }, resolved ? [block] : undefined,
        source, "/usr/bin/gh")).toMatchObject({ block: true });
      expect(source.pullRequest).not.toHaveBeenCalled();
    });

    it.each(endpointSuffixes)("protects GraphQL endpoints with suffix %s", async (suffix) => {
      for (const options of [
        `-d '{"query":"mutation{x}"}'`,
        `--data 'query=mut%61tion{x}'`,
        `--future-body=opaque`,
        `-d @/tmp/mutation`,
      ]) {
        expect(await curlGate(`curl ${options} '${api}/graphql${suffix}'`)).toMatchObject({ block: true });
      }
    });

    it.each([
      `curl -sX PUT ${merge}`,
      `curl -sd '{"query":"mutation{mergePullRequest}"}' ${api}/graphql`,
      `curl -sF 'query=mutation{x}' ${api}/graphql`,
      `curl -sd @/tmp/mutation ${api}/graphql`,
      `curl -T /tmp/empty ${merge}`,
      `curl --upload-file /tmp/empty ${merge}`,
      `curl -X GET -X PUT ${merge}`,
    ])("refuses each send-back-2 bypass: %s", async (command) => {
      expect(await curlGate(command)).toMatchObject({ block: true });
    });

    it.each([
      "-T/tmp/empty", "--upload-file=/tmp/empty", "--future-body=opaque", "-Z",
      "--config /tmp/curlrc", "-K/tmp/curlrc", "--next", "--requ PUT", "--",
    ])("fails closed on unrecognized options at either protected endpoint: %s", async (option) => {
      for (const endpoint of [merge, `${api}/graphql`]) {
        expect(await curlGate(`curl ${option} ${endpoint}`)).toMatchObject({ block: true });
      }
    });

    it.each([
      "-XGET -XPUT", "--request GET -XPUT", "-XGET --request=PUT",
      "--request=GET --request PUT", "-X GET --request=GET -XPUT",
    ])("uses the last request across supported spellings: %s", async (options) => {
      expect(await curlGate(`curl ${options} ${merge}`)).toMatchObject({ block: true });
    });

    it.each(["-X", "--request"])("refuses a missing request value: %s", async (option) => {
      expect(await curlGate(`curl ${merge} ${option}`)).toMatchObject({ block: true });
    });

    it.each(documents)("refuses mutation/subscription words anywhere in a GraphQL document: %s", async (document) => {
      expect(await curlGate(curlGraph(document))).toMatchObject({ block: true });
    });

    it.each(inlineOptions)("refuses inline document payloads for %s", async (option) => {
      for (const document of documents) {
        const payload = JSON.stringify({ query: document });
        for (const separator of separators(option)) {
          expect(await curlGate(`curl ${api}/graphql ${option}${separator}'${payload}'`)).toMatchObject({ block: true });
        }
        expect(await curlGate(`curl ${api}/graphql ${option} '${document}'`)).toMatchObject({ block: true });
      }
    });

    it.each(fieldOptions)("refuses mutation/subscription fields for %s", async (option) => {
      for (const document of documents) {
        for (const separator of separators(option)) {
          expect(await curlGate(`curl ${api}/graphql ${option}${separator}'query=${document}'`))
            .toMatchObject({ block: true });
        }
      }
    });

    it.each(encodedOptions)("decodes form-encoded bodies before scanning with %s", async (option) => {
      for (const payload of [
        "query=mut%61tion{x}",
        "query=%6D%75%74%61%74%69%6F%6E%7BmergePullRequest%7D",
        "query=query%7Bviewer%7Blogin%7D%7D+%4D%55%54%41%54%49%4F%4E%7BenqueuePullRequest%7D",
        "query=%73%75%62%73%63%72%69%70%74%69%6F%6E%7Bviewer%7D",
        encodeURIComponent(JSON.stringify({ query: "\n" + query() })),
      ]) {
        for (const separator of separators(option)) {
          expect(await curlGate(`curl ${api}/graphql ${option}${separator}'${payload}'`))
            .toMatchObject({ block: true });
        }
      }
    });

    it.each([
      ...["--data", "-d", "--data-binary", "--data-ascii", "--json"]
        .flatMap((option) => ["@/tmp/body", "@-"].map((payload) => ({ option, payload }))),
      ...["@/tmp/body", "query@/tmp/body", "@-", "query@-"]
        .map((payload) => ({ option: "--data-urlencode", payload })),
      ...["-F", "--form"]
        .flatMap((option) => ["query=@/tmp/body", "query=</tmp/body", 'query="@/tmp/body"', "query=@-", "query=<-"]
          .map((payload) => ({ option, payload }))),
    ])("refuses opaque file bodies: $option $payload", async ({ option, payload }) => {
      for (const separator of separators(option)) {
        expect(await curlGate(`curl ${api}/graphql ${option}${separator}'${payload}'`))
          .toMatchObject({ block: true });
      }
    });

    it.each([...inlineOptions, ...fieldOptions])("refuses a missing body for %s", async (option) => {
      expect(await curlGate(`curl ${api}/graphql ${option}`)).toMatchObject({ block: true });
    });

    it.each(encodedOptions)("refuses malformed form encoding with %s", async (option) => {
      for (const payload of ["query=%", "query=%C0%AF"]) {
        expect(await curlGate(`curl ${api}/graphql ${option} '${payload}'`)).toMatchObject({ block: true });
      }
    });

    it("checks repeated payloads and attached short flags with an absolute curl path", async () => {
      expect(await curlGate(`/usr/bin/curl -XPUT ${merge}`)).toMatchObject({ block: true });
      expect(await curlGate(`curl ${api}/graphql -d'query { viewer { login } }' -d'${query()}'`))
        .toMatchObject({ block: true });
      for (const option of [...inlineOptions, ...fieldOptions]) {
        expect(await curlGate(`/usr/bin/curl ${api}/graphql --data 'query { viewer { login } }' ${option} '${query()}'`))
          .toMatchObject({ block: true });
      }
    });
  });

  it.each([
    {
      curl: `curl ${api}/repos/fixture/repo/pulls/101`,
      gh: "gh api repos/fixture/repo/pulls/101",
    },
    {
      curl: `curl -X GET ${merge}`,
      gh: "gh api repos/fixture/repo/pulls/101/merge -X GET",
    },
    {
      curl: `curl --request=GET ${merge}`,
      gh: "gh api repos/fixture/repo/pulls/101/merge --method=GET",
    },
    {
      curl: curlGraph("query { viewer { login } }"),
      gh: "gh api graphql -f 'query=query { viewer { login } }'",
    },
    {
      curl: curlGraph("{ viewer { login } }"),
      gh: "gh api graphql -f 'query={ viewer { login } }'",
    },
  ])("leaves read-only curl calls alone like the gh branch, without a ticket: $curl", async ({ curl, gh }) => {
    const { source } = gradingFixture();
    const gate = (command: string) => gateDecisionMutation(exec(command), undefined, source, "/usr/bin/gh");
    expect(await gate(gh)).toBeUndefined();
    expect(await gate(curl)).toBeUndefined();
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each([
    { url: merge, method: "GET" },
    { url: merge, method: "HEAD" },
    { url: `${api}/graphql`, method: "POST", body: '{"query":"query { viewer { login } }"}' },
    { url: `${api}/repos/fixture/repo/pulls/101`, method: "GET" },
  ])("leaves literal read-only HTTP tools alone: $url", async (params) => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation({ toolName: "http_request", params }, undefined, source, "/usr/bin/gh"))
      .toBeUndefined();
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each([
    `wget ${merge}`,
    `wget --method=GET ${merge}`,
    `wget --quiet --method GET ${merge}`,
    `wget --post-data='{"query":"query { viewer { login } }"}' ${api}/graphql`,
    `curl -X POST '${api}/graphql?query=query%7Bviewer%7Blogin%7D%7D'`,
    `curl -s -S --silent --show-error -f --fail ${merge}`,
    `curl -X PUT -X GET ${merge}`,
    `curl -XPUT --request=GET ${merge}`,
    `curl --request=PUT -XGET ${merge}`,
    `curl --request PUT --request GET ${merge}`,
    `curl ${api}/graphql --data-raw '-literal'`,
    `curl ${api}/graphql --data-raw=-literal`,
    `curl ${api}/graphql --form-string 'query=-literal'`,
    `curl --future-body=opaque ${api}/repos/fixture/repo/pulls/101`,
  ])("preserves recognized reads and leaves unrelated curl routes alone: %s", async (command) => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation(exec(command), undefined, source, "/usr/bin/gh")).toBeUndefined();
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(inlineOptions)("leaves pure queries alone with %s", async (option) => {
    const { source } = gradingFixture();
    for (const document of ["query { viewer { login } }", "{ viewer { login } }",
      "# comment\nquery { viewer { ...Rule } } fragment Rule on User { login }"]) {
      const payload = JSON.stringify({ query: document });
      expect(await gateDecisionMutation(exec(`curl ${api}/graphql ${option} '${payload}'`), undefined, source, "/usr/bin/gh"))
        .toBeUndefined();
    }
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(fieldOptions)("leaves readable query fields alone with %s", async (option) => {
    const { source } = gradingFixture();
    for (const separator of separators(option)) {
      for (const payload of ["query=query { viewer { login } }", "query={ viewer { login } }",
        "query=query { viewer { login @include(if: true) } }"]) {
        expect(await gateDecisionMutation(exec(`curl ${api}/graphql ${option}${separator}'${payload}'`), undefined, source, "/usr/bin/gh"))
          .toBeUndefined();
      }
    }
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(["--data-raw", "--form-string"])("does not mistake literal @ for a file with %s", async (option) => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation(exec(`curl ${api}/graphql ${option} 'query=@literal'`), undefined, source, "/usr/bin/gh"))
      .toBeUndefined();
    expect(source.pullRequest).not.toHaveBeenCalled();
  });

  it.each(encodedOptions)(
    "leaves form-decoded pure queries alone with %s", async (option) => {
      const { source } = gradingFixture();
      for (const suffix of ["", ...endpointSuffixes]) {
        for (const payload of ["query=query%7Bviewer%7Blogin%7D%7D", "query=query+%7B+viewer+%7B+login+%7D+%7D"]) {
          expect(await gateDecisionMutation(exec(`curl '${api}/graphql${suffix}' ${option} '${payload}'`), undefined, source, "/usr/bin/gh"))
            .toBeUndefined();
        }
      }
      expect(source.pullRequest).not.toHaveBeenCalled();
    },
  );

  it.each(["graphql-other", "graphql/other"])("does not protect unrelated endpoint %s", async (endpoint) => {
    const { source } = gradingFixture();
    expect(await gateDecisionMutation(exec(`curl --future-body=opaque ${api}/${endpoint}`), undefined, source, "/usr/bin/gh"))
      .toBeUndefined();
    expect(source.pullRequest).not.toHaveBeenCalled();
  });
});

describe("1. GraphQL endpoint goes through the strict GraphQL check only", () => {
  const document = 'mutation{addPullRequestReview(input:{pullRequestId:"PR_fixture101",event:APPROVE}){clientMutationId}}';
  const endpoints = ["graphql", "/graphql", "https://api.github.com/graphql"];
  const methods = ["-X GET", "-XGET", "--method GET", "--method=GET", "-X POST", "--method=POST"];
  const commands = endpoints.flatMap((endpoint) => methods.flatMap((method) => [
    `gh api ${method} ${endpoint} -f 'query=${document}'`,
    `gh api ${endpoint} ${method} -f 'query=${document}'`,
    `gh api ${method} ${endpoint} -f 'query=query{viewer{login}}'`,
    `gh api ${endpoint} ${method} -f 'query=query{viewer{login}}'`,
  ]));

  it.each(commands)("1. GraphQL endpoint goes through the strict GraphQL check only: %s", async (command) => {
    const { gate } = await fixture();
    expect(await gate(exec(command))).toMatchObject({ block: true });
  });
});

describe("2. No headers or input file on the read-only path", () => {
  const header = "X-HTTP-Method-Override: PUT";
  const options = [
    `-H '${header}'`, `'-H${header}'`, `'-H=${header}'`,
    ...["header", "input"].flatMap((name) => {
      const value = name === "header" ? header : "/tmp/body";
      return Array.from({ length: name.length }, (_, index) => `--${name.slice(0, index + 1)}`)
        .flatMap((flag) => [`${flag} '${value}'`, `${flag}='${value}'`]);
    }),
  ];
  const commands = options.flatMap((option) => [
    `gh api -X GET repos/o/r/pulls/101/merge ${option}`,
    `gh api repos/o/r/pulls/101/merge ${option}`,
    `gh api -XGET repos/o/r/pulls/101/merge ${option} -f state=closed`,
    `gh api repos/o/r/pulls/101/merge --method=GET ${option}`,
  ]);

  it.each(commands)("2. No headers or input file on the read-only path: %s", async (command) => {
    const { gate } = await fixture();
    expect(await gate(exec(command))).toMatchObject({ block: true });
  });
});

describe("3. Mutation words anywhere refuse", () => {
  const documents = [
    'query{viewer{login}} mutation{mergePullRequest(input:{pullRequestId:"PR_fixture101"}){clientMutationId}}',
    '{viewer{login}} mutation M{enqueuePullRequest(input:{pullRequestId:"PR_fixture101"}){clientMutationId}}',
    'query{viewer{login}} MUTATION{mergePullRequest(input:{pullRequestId:"PR_fixture101"}){clientMutationId}}',
    '# comment\nmutation{mergePullRequest(input:{pullRequestId:"PR_fixture101"}){clientMutationId}}',
    'query{viewer{login}}\n# comment\nmutation{mergePullRequest(input:{pullRequestId:"PR_fixture101"}){clientMutationId}}',
    "query{viewer{...Rule}} fragment Rule on User { mutation { login } }",
    "query{viewer{...Rule}} fragment Rule on User { MUTATION { login } }",
    "query{viewer{login}}\n# mutation",
    "subscription{viewer{login}}",
    "query{viewer{login}} subscription S{viewer{login}}",
    "{viewer{login}} SUBSCRIPTION S{viewer{login}}",
    "query{viewer{...Rule}} fragment Rule on User { subscription { login } }",
  ];

  it.each(documents)("3. Mutation words anywhere refuse: %s", async (document) => {
    const { gate } = await fixture();
    expect(await gate(exec(`gh api graphql -f 'query=${document}'`))).toMatchObject({ block: true });
  });
});
