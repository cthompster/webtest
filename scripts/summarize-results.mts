// Turns Playwright JSON reports into a Markdown summary of failed and flaky tests and, when an
// Anthropic API key is available, adds a triage from Claude: likely root causes, grouped, with
// a suggested next step for each. On GitHub Actions the summary goes to the job summary page.
//
//   node scripts/summarize-results.mts reports/results.json [more.json ...]
//
// Credentials: ANTHROPIC_API_KEY (CI secret), or `ant auth login` locally. A key that isn't scoped to
// a workspace also needs ANTHROPIC_WORKSPACE_ID (wrkspc_...). Without credentials, the
// plain summary is still written. This script never fails the build: test jobs already do that.

import Anthropic from '@anthropic-ai/sdk';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

type Result = { status: string; retry: number; error?: { message?: string }; errors?: { message?: string }[] };
type Test = { projectName: string; status: 'expected' | 'unexpected' | 'flaky' | 'skipped'; results: Result[] };
type Spec = { title: string; file: string; line: number; tests: Test[] };
type Suite = { title: string; specs?: Spec[]; suites?: Suite[] };
type Report = { suites: Suite[] };

type Row = { project: string; title: string; location: string; status: Test['status']; attempts: number; errors: string[] };

const MODEL = 'claude-opus-5-5';
const MAX_FOR_CLAUDE = 40; // failures sent for triage; the summary says when there were more
const MAX_ERROR_CHARS = 2000;

const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');
/** Escape text for a Markdown table cell. */
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
/** Escape Markdown emphasis characters in text placed inside _italics_. */
const plain = (s: string) => s.replace(/[_*`]/g, '\\$&');

function collect(suite: Suite, path: string[], rows: Row[]) {
  const here = suite.title && !suite.title.endsWith('.ts') ? [...path, suite.title] : path;
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests) {
      const errors = test.results
        .flatMap(r => r.errors?.length ? r.errors : r.error ? [r.error] : [])
        .map(e => stripAnsi(e.message ?? '').slice(0, MAX_ERROR_CHARS))
        .filter(Boolean);
      rows.push({
        project: test.projectName,
        title: [...here, spec.title].join(' › '),
        location: `${spec.file}:${spec.line}`,
        status: test.status,
        attempts: test.results.length,
        errors: [...new Set(errors)],
      });
    }
  }
  for (const child of suite.suites ?? []) collect(child, here, rows);
}

function loadRows(files: string[]): Row[] {
  const rows: Row[] = [];
  for (const file of files) {
    if (!existsSync(file)) {
      console.warn(`skipping ${file}: not found`);
      continue;
    }
    const report = JSON.parse(readFileSync(file, 'utf8')) as Report;
    for (const suite of report.suites) collect(suite, [], rows);
  }
  return rows;
}

function plainSummary(rows: Row[]): string {
  const projects = [...new Set(rows.map(r => r.project))].sort();
  const count = (p: string, s: Test['status']) => rows.filter(r => r.project === p && r.status === s).length;
  const firstLine = (r: Row) => cell((r.errors[0] ?? 'no error message').split('\n')[0]);
  const name = (r: Row) => `${cell(r.title)} (\`${r.location}\`)`;

  const lines = [
    '## Test results',
    '',
    '| Project | Passed | Failed | Flaky (passed on retry) | Skipped |',
    '|---|---:|---:|---:|---:|',
    ...projects.map(p => `| ${p} | ${count(p, 'expected')} | ${count(p, 'unexpected')} | ${count(p, 'flaky')} | ${count(p, 'skipped')} |`),
  ];

  const failed = rows.filter(r => r.status === 'unexpected');
  const flaky = rows.filter(r => r.status === 'flaky');
  if (failed.length) {
    lines.push('', `### Failed (${failed.length})`, '', '| Project | Test | Error |', '|---|---|---|');
    for (const r of failed) lines.push(`| ${r.project} | ${name(r)} | ${firstLine(r)} |`);
  }
  if (flaky.length) {
    lines.push('', `### Flaky (${flaky.length})`, '', 'These failed at first and passed on a retry.', '', '| Project | Test | First error |', '|---|---|---|');
    for (const r of flaky) lines.push(`| ${r.project} | ${name(r)} | ${firstLine(r)} |`);
  }
  if (!failed.length && !flaky.length) lines.push('', 'Every test passed on its first attempt.');
  return lines.join('\n');
}

const SYSTEM = `You triage automated test results for a QA engineering team.

The suite has two parts:
- UI tests (projects chromium, firefox, webkit) that run with Playwright against a live third-party demo site, https://demo.playwright.dev/todomvc. That site can change or go down without notice.
- API tests (project "api") against a small mock order management service that is started from this repository for each run.

You get the tests that failed, and the tests that failed and then passed on retry ("flaky"), with their error messages. Group them by probable root cause. For each group, write:
- a short name for the cause, and which tests and browsers it covers
- the category: product bug, test bug, timing or flakiness, or environment (network, third-party site, CI runner)
- the evidence from the error messages that points to it, and how confident you are
- one concrete next step

Note any pattern across groups, such as every failure being in one browser, or every failure being a network error. Do not invent details that the errors do not show; say what you would check if the evidence is thin. Write GitHub-flavored Markdown with a level-3 heading per group, under 400 words in total.`;

async function triage(rows: Row[]): Promise<string> {
  const problems = rows.filter(r => r.status === 'unexpected' || r.status === 'flaky');
  const sent = problems.slice(0, MAX_FOR_CLAUDE);
  const note = problems.length > sent.length
    ? `\n\nOnly the first ${sent.length} of ${problems.length} problem tests are included here.`
    : '';
  const payload = sent.map(({ project, title, location, status, attempts, errors }) => ({
    project, title, location, status: status === 'unexpected' ? 'failed' : 'flaky', attempts, errors,
  }));

  // A key that isn't scoped to one workspace needs the workspace named on every request.
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID;
  const client = new Anthropic(workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } } : {});
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    messages: [{ role: 'user', content: `Test results to triage:${note}\n\n${JSON.stringify(payload, null, 2)}` }],
  });

  if (response.stop_reason === 'refusal') return '_Claude declined to triage these results._';
  const text = response.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
  const truncated = response.stop_reason === 'max_tokens' ? '\n\n_The triage was cut off at the token limit._' : '';
  return `${text}${truncated}${note ? `\n\n_${note.trim()}_` : ''}`;
}

async function main() {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error('usage: node scripts/summarize-results.mts <playwright-json-report> [...]');
    return;
  }
  const rows = loadRows(files);
  let markdown = rows.length ? plainSummary(rows) : '## Test results\n\nNo test results were found.';

  // EXPECTED_PROJECTS (comma-separated) lists projects that should have results. A missing one
  // means its job failed before its tests ran, so never let the summary read as all-clear.
  const expected = (process.env.EXPECTED_PROJECTS ?? '').split(',').map(p => p.trim()).filter(Boolean);
  const missing = expected.filter(p => !rows.some(r => r.project === p));
  if (missing.length)
    markdown += `\n\n> [!WARNING]\n> No results for: ${missing.join(', ')}. Those jobs failed before their tests ran; check their logs.`;

  const hasProblems = rows.some(r => r.status === 'unexpected' || r.status === 'flaky');
  if (hasProblems) {
    markdown += '\n\n## AI triage (Claude)\n\n';
    try {
      markdown += await triage(rows);
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) {
        markdown += '_Skipped: no valid Anthropic credentials. Add an `ANTHROPIC_API_KEY` repository secret to turn this on._';
      } else if (error instanceof Anthropic.RateLimitError) {
        markdown += '_Skipped: the Claude API rate limit was hit._';
      } else if (error instanceof Anthropic.APIError) {
        // The message carries the API's reason (for example a low credit balance), never the key.
        markdown += `_Skipped: the Claude API returned an error (${error.status ?? 'no status'}): ${plain(error.message)}_`;
      } else {
        // Usually missing credentials: the client throws before sending anything.
        const message = error instanceof Error ? error.message : String(error);
        markdown += `_Skipped: ${plain(message.split('.')[0])}. Add an \`ANTHROPIC_API_KEY\` repository secret to turn this on._`;
      }
    }
  }

  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

main().catch(error => {
  console.error('could not summarize results:', error);
});
