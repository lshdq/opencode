#!/usr/bin/env bun

import { $ } from "bun"
import { constants } from "node:fs"
import { copyFile, mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import pkg from "../package.json"
import { resolveOpencodePty } from "./opencode-pty"
import { resolveRipgrep } from "./ripgrep"

if (process.env.OPENCODE_SIGNED_HELPERS_DIR) {
  throw new Error("OPENCODE_SIGNED_HELPERS_DIR must not be set when staging unsigned helpers")
}

const dir = path.resolve(import.meta.dirname, "..")
const outdir = path.resolve(
  dir,
  process.argv.find((arg) => arg.startsWith("--outdir="))?.slice("--outdir=".length) ?? ".cache/windows-helpers",
)
if (outdir === dir) throw new Error("--outdir must not be the package directory")
process.chdir(dir)

await mkdir(outdir, { recursive: true })
if ((await readdir(outdir)).length > 0) throw new Error(`--outdir must be empty: ${outdir}`)

if (!process.argv.includes("--skip-install")) {
  await $`bun install --no-save --os="win32" --cpu="*" @opencode/pty@${pkg.dependencies["@opencode/pty"]}`
}

for (const arch of ["x64", "arm64"] as const) {
  const ripgrep = await resolveRipgrep({ os: "win32", arch })
  if (!ripgrep) throw new Error(`Missing ripgrep target for win32-${arch}`)
  const rgDest = path.join(outdir, "ripgrep", `win32-${arch}`, "rg.exe")
  await mkdir(path.dirname(rgDest), { recursive: true })
  await copyFile(ripgrep.path, rgDest, constants.COPYFILE_EXCL)

  const pty = await resolveOpencodePty({ platform: "win32", arch })
  if (!pty) throw new Error(`Missing opencode-pty target for win32-${arch}`)
  const ptyDest = path.join(outdir, "opencode-pty", `win32-${arch}`, "opencode-pty.exe")
  await mkdir(path.dirname(ptyDest), { recursive: true })
  await copyFile(pty.source, ptyDest, constants.COPYFILE_EXCL)
}

console.log(`staged Windows helpers into ${outdir}`)
