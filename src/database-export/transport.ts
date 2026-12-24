// A path is the segments after `/plugins/<id>/api/full-export/`, unencoded, so a provisioning relPath with `/` stays one.

import { createWriteStream } from 'node:fs'
import { rename, unlink } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export interface ExportRequestOptions {
  signal: AbortSignal
  query?: Readonly<Record<string, string>>
}

export interface ExportTransport {
  getJson(path: readonly string[], opts: ExportRequestOptions): Promise<unknown>
  getStream(path: readonly string[], opts: ExportRequestOptions): Promise<Readable>
}

const ERROR_BODY_CHARS = 200

export function httpTransport(
  baseUrl: string,
  pluginId: string,
  fetchImpl: typeof fetch
): ExportTransport {
  const root = `${baseUrl.replace(/\/$/, '')}/plugins/${pluginId}/api/full-export`

  const request = async (path: readonly string[], opts: ExportRequestOptions) => {
    const url = new URL(`${root}/${path.map(encodeURIComponent).join('/')}`)
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      url.searchParams.set(key, value)
    }
    const res = await fetchImpl(url.toString(), { signal: opts.signal })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}: ${body.slice(0, ERROR_BODY_CHARS)}`)
    }
    return res
  }

  return {
    async getJson(path, opts) {
      return (await request(path, opts)).json()
    },
    async getStream(path, opts) {
      const res = await request(path, opts)
      if (!res.body) {
        throw new Error('response body is empty')
      }
      return Readable.fromWeb(res.body)
    }
  }
}

function limitTo(maxBytes: number): Transform {
  let seen = 0
  return new Transform({
    transform(chunk: Buffer | string, _encoding, done) {
      seen += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      if (seen > maxBytes) done(new Error(`larger than the ${maxBytes} bytes there is room for`))
      else done(null, chunk)
    }
  })
}

// Failed writes unlink the partial so half-written data can't slip into the next snapshot.
export async function atomicWrite(
  source: Readable,
  finalPath: string,
  maxBytes = Number.POSITIVE_INFINITY
): Promise<number> {
  const partialPath = `${finalPath}.partial`
  const sink = createWriteStream(partialPath)
  try {
    await pipeline(source, limitTo(maxBytes), sink)
    await rename(partialPath, finalPath)
    // What reached the file, whatever chunks the source produced.
    return sink.bytesWritten
  } catch (err) {
    await unlink(partialPath).catch(() => undefined)
    throw err
  }
}
