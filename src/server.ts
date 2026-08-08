#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  loadSuites,
  parseHistory,
  analyzeDrift,
  run,
  ConfigError,
  type Suite,
  type SuiteResult,
  type CaseResult,
  type CalibrationStamp,
  type SystemUnderTest,
  type JudgeProvider,
  type EmbeddingProvider,
} from '@holisticconsulting/evalgate'

/**
 * Phase 1 is read-only: nothing here writes a file. `run_suite` executes the
 * system under test and may bill a provider, but it returns the result in
 * memory rather than writing .evalgate/result.json — a suite artifact is state
 * an agent shouldn't be able to overwrite by accident. Writing lands in phase 2.
 */

const server = new McpServer({ name: 'evalgate', version: '0.1.0' })

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
})

const fail = (message: string) => ({
  isError: true,
  content: [{ type: 'text' as const, text: message }],
})

/**
 * A tool that throws kills the request with a stack trace the model can't act
 * on. Config errors are the common case here — a wrong path, a malformed suite
 * — and the message is the useful part, so it is returned as tool content.
 */
async function guard<T>(fn: () => Promise<T>): Promise<T | ReturnType<typeof fail>> {
  try {
    return await fn()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return fail(e instanceof ConfigError ? `config error: ${msg}` : msg)
  }
}

const readJson = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(resolve(path), 'utf8'))

// ---------------------------------------------------------------------------

server.registerTool(
  'list_suites',
  {
    title: 'List eval suites',
    description:
      'Load and validate the eval suites in a directory or file. Returns each suite name, its cases, the assertions declared on each case, and the threshold policy that gates it. Read-only — no model calls, no cost.',
    inputSchema: {
      suitePath: z.string().describe('Directory of suite YAML files, or a single suite file.'),
    },
  },
  async ({ suitePath }) =>
    guard(async () => {
      const suites: Suite[] = await loadSuites(suitePath)
      return ok({
        suites: suites.map(s => ({
          name: s.name,
          samples: s.samples ?? 3,
          thresholds: s.thresholds,
          judge: s.judge ?? null,
          cases: s.cases.map(c => ({
            id: c.id,
            assertions: c.assertions.map(a => a.type),
            expectedDocs: c.expectedDocs ?? null,
          })),
        })),
      })
    }),
)

server.registerTool(
  'explain_result',
  {
    title: 'Explain an eval result',
    description:
      'Read an evalgate result artifact (.evalgate/result.json) and explain why it passed or failed: which gates tripped, which cases failed, and the per-assertion explanation for each — including the claim-level grounding breakdown. Read-only.',
    inputSchema: {
      resultPath: z.string().describe('Path to a result artifact written by `evalgate run --json`.'),
      failuresOnly: z
        .boolean()
        .optional()
        .describe('Only include cases that failed or were flagged critical. Defaults to true.'),
    },
  },
  async ({ resultPath, failuresOnly }) =>
    guard(async () => {
      const result = (await readJson(resultPath)) as SuiteResult
      const only = failuresOnly ?? true
      const interesting = (c: CaseResult) => c.critical || c.score < 1 || c.unstable

      return ok({
        suite: result.suite,
        sut: result.sut,
        passed: result.passed,
        mean: result.mean,
        // Absent means no calibration stamp matched this judge — the scores
        // below are unqualified, which is worth saying out loud.
        judgeAgreement: result.judgeAgreement ?? null,
        judgeCalibrated: result.judgeAgreement !== undefined,
        gates: result.gates,
        cost: result.cost,
        cases: (only ? result.cases.filter(interesting) : result.cases).map(c => ({
          caseId: c.caseId,
          score: c.score,
          critical: c.critical,
          unstable: c.unstable,
          variance: c.variance,
          assertions: c.assertions.map(a => ({
            type: a.type,
            score: a.score,
            explanation: a.explanation,
            critical: a.critical ?? false,
            meta: a.meta ?? null,
          })),
        })),
      })
    }),
)

server.registerTool(
  'check_drift',
  {
    title: 'Check quality drift',
    description:
      'Analyze .evalgate/history.jsonl for slow decline the per-PR regression gate cannot see. A case sliding a little each run passes every individual gate by construction. Reports per-series delta and slope. Read-only.',
    inputSchema: {
      historyPath: z.string().describe('Path to .evalgate/history.jsonl.'),
      window: z.number().int().positive().optional().describe('Most recent N runs to consider.'),
      threshold: z
        .number()
        .optional()
        .describe('Decline over the window that counts as drift. Defaults to evalgate’s own.'),
    },
  },
  async ({ historyPath, window, threshold }) =>
    guard(async () => {
      const records = parseHistory(await readFile(resolve(historyPath), 'utf8'))
      const reports = analyzeDrift(records, {
        ...(window !== undefined ? { window } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
      })
      return ok({
        suites: reports.map(r => ({
          suite: r.suite,
          runs: r.runs,
          from: r.from,
          to: r.to,
          threshold: r.threshold,
          drifting: r.drifting,
          mean: r.mean,
          cases: r.cases,
          // Reported, never flagged: a new case must not read as a regression.
          insufficientHistory: r.insufficient,
        })),
      })
    }),
)

server.registerTool(
  'judge_status',
  {
    title: 'Check whether the judge was calibrated',
    description:
      'Read .evalgate/calibration.json and report the judge’s measured agreement with human scores. An uncalibrated judge is a random number generator with good manners — call this before trusting any rubric or grounded score. Read-only.',
    inputSchema: {
      calibrationPath: z.string().describe('Path to .evalgate/calibration.json.'),
      judgeId: z
        .string()
        .optional()
        .describe('If given, verify the stamp belongs to this judge id.'),
    },
  },
  async ({ calibrationPath, judgeId }) =>
    guard(async () => {
      const stamp = (await readJson(calibrationPath)) as CalibrationStamp
      // The stamp is bound to a judge id so a judge swap cannot inherit the
      // previous judge's credibility. Mismatch is reported, never ignored.
      const boundTo = judgeId === undefined ? null : stamp.judge === judgeId
      return ok({
        judge: stamp.judge,
        agreement: stamp.agreement,
        passed: stamp.passed,
        calibratedAt: stamp.ts,
        set: stamp.set,
        matchesRequestedJudge: boundTo,
        ...(boundTo === false
          ? {
              warning: `calibration stamp belongs to judge "${stamp.judge}", not "${judgeId}" — this judge has no published agreement and its scores are unqualified`,
            }
          : {}),
      })
    }),
)

interface SutModule {
  default?: SystemUnderTest
  sut?: SystemUnderTest
  judge?: JudgeProvider
  embed?: EmbeddingProvider
}

interface JudgeStatus {
  judge: string | null
  agreement: number | null
  state: 'no-judge' | 'calibrated' | 'uncalibrated' | 'judge-mismatch' | 'failed-calibration'
  warning?: string
}

/**
 * Ported from evalgate's cli.ts `loadAgreement`, which is where the stamp is
 * resolved — `run()` on its own neither publishes agreement nor warns. Without
 * this the server would hand back judged scores with a null agreement, which
 * reads as "no judge" when the truth is "nobody ever measured this judge".
 *
 * Agreement is published with every judged score or not at all, and a stamp
 * from a different judge is worse than no stamp: it attaches one judge's
 * credibility to another judge's numbers.
 */
async function resolveJudge(
  judgeId: string | undefined,
  calibrationPath: string,
): Promise<JudgeStatus> {
  if (!judgeId) return { judge: null, agreement: null, state: 'no-judge' }

  let stamp: CalibrationStamp
  try {
    stamp = (await readJson(calibrationPath)) as CalibrationStamp
  } catch {
    return {
      judge: judgeId,
      agreement: null,
      state: 'uncalibrated',
      warning: `judge "${judgeId}" has no calibration at ${calibrationPath} — run \`evalgate calibrate\`. An uncalibrated judge is a random number generator with good manners.`,
    }
  }

  if (stamp.judge !== judgeId) {
    return {
      judge: judgeId,
      agreement: null,
      state: 'judge-mismatch',
      warning: `calibration is for judge "${stamp.judge}" but "${judgeId}" is running — agreement not published`,
    }
  }
  if (!stamp.passed) {
    return {
      judge: judgeId,
      agreement: stamp.agreement,
      state: 'failed-calibration',
      warning: `judge "${judgeId}" last failed calibration (agreement ${stamp.agreement})`,
    }
  }
  return { judge: judgeId, agreement: stamp.agreement, state: 'calibrated' }
}

server.registerTool(
  'run_suite',
  {
    title: 'Run an eval suite',
    description:
      'Run the suites at a path against a system-under-test module and return the scored result. EXECUTES the SUT module and may call model providers, so it can incur real cost. Writes nothing — the result is returned in memory, not saved as an artifact.',
    inputSchema: {
      suitePath: z.string().describe('Directory of suite YAML files, or a single suite file.'),
      sutModule: z
        .string()
        .describe('Path to the module exporting the system under test as `default` or `sut`.'),
      concurrency: z.number().int().positive().optional().describe('Cases evaluated at once.'),
      calibrationPath: z
        .string()
        .optional()
        .describe(
          'Path to the calibration stamp. Defaults to .evalgate/calibration.json beside the suite.',
        ),
    },
  },
  async ({ suitePath, sutModule, concurrency, calibrationPath }) =>
    guard(async () => {
      const suites = await loadSuites(suitePath)
      const mod = (await import(resolve(sutModule))) as SutModule
      const sut = mod.default ?? mod.sut
      if (!sut) {
        return fail(`${sutModule}: must export a SystemUnderTest as \`default\` or \`sut\``)
      }

      const judgeStatus = await resolveJudge(
        mod.judge?.id,
        calibrationPath ?? join(resolve(suitePath), '.evalgate/calibration.json'),
      )

      const warnings: string[] = []
      if (judgeStatus.warning) warnings.push(judgeStatus.warning)
      const results: SuiteResult[] = []
      for (const suite of suites) {
        results.push(
          await run({
            suite,
            sut,
            ...(mod.judge ? { judge: mod.judge } : {}),
            ...(mod.embed ? { embed: mod.embed } : {}),
            ...(concurrency !== undefined ? { concurrency } : {}),
            warn: m => warnings.push(m),
          }),
        )
      }

      return ok({
        // Mirrors the CLI's exit-code semantics: any suite failing fails the run.
        passed: results.every(r => r.passed),
        // Every judged score below is only as trustworthy as this block.
        judgeStatus,
        warnings,
        suites: results.map(r => ({
          suite: r.suite,
          sut: r.sut,
          mean: r.mean,
          passed: r.passed,
          judgeAgreement: judgeStatus.agreement,
          gates: r.gates,
          cost: r.cost,
          cases: r.cases.map(c => ({
            caseId: c.caseId,
            score: c.score,
            critical: c.critical,
            unstable: c.unstable,
            assertions: c.assertions.map(a => ({
              type: a.type,
              score: a.score,
              explanation: a.explanation,
              critical: a.critical ?? false,
              meta: a.meta ?? null,
            })),
          })),
        })),
      })
    }),
)

await server.connect(new StdioServerTransport())
