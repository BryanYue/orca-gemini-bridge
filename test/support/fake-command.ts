// Stand-in for `ego-browser` and `orca`, run as a real child process. Like those, it only hands on what it is asked to
// the app that is running, which here is the test itself: see outside.ts.
import { readFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const [name, ...args] = process.argv.slice(2)
const input = name === 'ego-browser' ? readFileSync(0, 'utf8') : ''
const socket = net.connect(path.join(os.homedir(), 'app.sock'))
let reply = ''
socket.setEncoding('utf8')
socket.on('data', (chunk) => (reply += chunk))
socket.on('end', () => {
  const { stdout = '', stderr = '', code = 0 } = JSON.parse(reply) as { stdout?: string; stderr?: string; code?: number }
  process.stderr.write(stderr)
  process.stdout.write(stdout)
  process.exitCode = code
})
socket.end(JSON.stringify({ name, args, input }))
