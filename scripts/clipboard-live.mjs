import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'


const ROOT = path.resolve(import.meta.dirname, '..')
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clipboard-live-'))
const bundleFile = path.join(TEMP, 'pasteboard.mjs')
const out = process.argv[2] ?? path.join(TEMP, 'clipboard-live.png')

await esbuild.build({
  entryPoints: [path.join(ROOT, 'src', 'pasteboard.ts')],
  outfile: bundleFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
})
const pasteboard = await import(pathToFileURL(bundleFile).href)

console.log(`backend: ${pasteboard.clipboardImageBackend() ?? 'none'}`)
console.log(`supported: ${pasteboard.clipboardImageSupported()}`)
const image = await pasteboard.readClipboardImage()
if (image === undefined) {
  console.log('result: no image')
  fs.rmSync(TEMP, { recursive: true, force: true })
  process.exitCode = 1
} else {
  const bytes = Buffer.from(image.base64, 'base64')
  fs.writeFileSync(out, bytes)
  console.log(`result: ${image.mime} ${bytes.length} bytes -> ${out}`)
  fs.rmSync(TEMP, { recursive: true, force: true })
}
