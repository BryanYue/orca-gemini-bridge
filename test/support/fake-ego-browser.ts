// Stand-in for the ego-browser CLI, run as a real child process by DefaultEgoRunner.
// The server name picks the scenario because it is the only per-dispatch value the runner forwards:
//   "<cut point>.<throw|timeout|truncate|killed>", "connect_fail" or "stage_denied".
// Like the real CLI (ego-browser-output.json), it prints nothing until the script has ended.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runDispatchScript, type CutPoint, type FakePageRun } from './fake-gemini-page.ts'

const scenario = process.argv.find((arg) => arg.startsWith('--ego-server-name='))?.split('=')[1] ?? ''
const [cutAt, how] = scenario.split('.')
const script = readFileSync(0, 'utf8')

const run: FakePageRun = { log: [], lines: [] }
const saveLog = () => writeFileSync(path.join(os.homedir(), `log-${scenario}.json`), JSON.stringify(run.log))

if (scenario === 'connect_fail') {
  const { cannotConnect } = JSON.parse(
    readFileSync(new URL('../fixtures/ego-browser-output.json', import.meta.url), 'utf8'),
  ) as { cannotConnect: { exitCode: number; stderr: string } }
  process.stderr.write(cannotConnect.stderr)
  process.exitCode = cannotConnect.exitCode
} else {
  if (scenario === 'stage_denied') {
    // A directory in its place makes the write fail without deleting anything.
    const stagePath = script.match(/^const STAGE_PATH = (".*");$/m)?.[1]
    if (stagePath) mkdirSync(JSON.parse(stagePath) as string)
  }
  await runDispatchScript(
    script,
    {
      sendFound: cutAt !== 'entered',
      cutAt: cutAt as CutPoint,
      onCut: () => {
        saveLog()
        if (how === 'killed') process.kill(process.pid, 'SIGKILL')
        if (how !== 'timeout') throw new Error(`cut at ${cutAt}`)
        setInterval(() => {}, 1000)
        return new Promise<never>(() => {})
      },
    },
    run,
  )
  saveLog()
  const printed = run.lines.join('\n')
  process.stdout.write(
    how === 'truncate'
      ? printed.slice(0, -10)
      : `${printed}\n[1 "gemini-bridge-web-1" ready: p1 "Google Gemini"]\n`,
  )
}
