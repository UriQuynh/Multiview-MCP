import { execFile } from 'node:child_process'

export interface RunOptions {
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

/** Runs a tool and resolves with its raw stdout; rejects with the tool's own message. */
export function run(file: string, args: string[], opts: RunOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', timeout: opts.timeoutMs ?? 20_000, maxBuffer: 64 * 1024 * 1024, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const detail = stderr.toString().trim() || stdout.toString().trim().slice(0, 500)
        const why = err.killed ? `timed out after ${opts.timeoutMs ?? 20_000} ms` : detail || err.message
        reject(new Error(`${file.split('/').pop()} ${args.slice(0, 4).join(' ')}: ${why}`))
      }
    )
  })
}

export const runText = async (file: string, args: string[], opts?: RunOptions): Promise<string> => (await run(file, args, opts)).toString('utf8')
