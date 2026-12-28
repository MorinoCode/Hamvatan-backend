import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// ورودی واقعی سرور: listen، پاسخ health، خاموشی تمیز با SIGTERM و خطای
// پورت اشغال. child_process چون src/server.js خودش process را بالا می‌آورد.

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function start(port, wrapper = false) {
  const args = wrapper
    ? [
        '--env-file-if-exists=.env',
        '-e',
        "import('./src/server.js'); process.on('message', (message) => { if (message === 'stop') process.emit('SIGTERM') })",
      ]
    : ['--env-file-if-exists=.env', 'src/server.js']
  const child = spawn(process.execPath, args, {
    cwd: backendRoot,
    detached: true,
    windowsHide: true,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      LOG_LEVEL: 'silent',
      LOG_FILE: '',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe', ...(wrapper ? ['ipc'] : [])],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal, output })))
  return { child, exited }
}

async function waitForHealth(port) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (response.ok || response.status === 503) return response
    } catch {
      // سرور هنوز گوش نمی‌دهد.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return null
}

test('the real server listens, serves health and shuts down cleanly on SIGTERM', async () => {
  const port = await freePort()
  const { child, exited } = start(port, true)
  try {
    const health = await waitForHealth(port)
    assert.ok(health, 'سرور در زمان مقرر بالا آمد')
    const body = await health.json()
    assert.ok(['ok', 'degraded'].includes(body.status))
    assert.equal(typeof body.version, 'string')
    assert.equal(typeof body.db.status, 'string')
    assert.match(body.checkedAt, /^\d{4}-\d{2}-\d{2}T/)

    child.send('stop')
    const exit = await exited
    assert.equal(exit.code, 0, exit.output)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

test('a port already in use makes the server exit non-zero', async () => {
  const port = await freePort()
  const blocker = createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1', resolve)
  })

  try {
    const { exited } = start(port)
    const exit = await exited
    assert.equal(exit.code, 1, exit.output)
  } finally {
    await new Promise((resolve) => blocker.close(resolve))
  }
})
