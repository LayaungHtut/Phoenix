#!/usr/bin/env node

const childProcess = require("child_process")
const path = require("path")

const cliDir = path.resolve(__dirname, "..")
const entry = path.join(cliDir, "src", "index.ts")
const preloadNode = require.resolve("@opentui/solid/preload", { paths: [cliDir] })
const preload = path.join(path.dirname(preloadNode), "preload.js")
const bunBin = process.env.PHOENIX_BUN_BIN || "bun"

const child = childProcess.spawn(bunBin, ["run", "--preload", preload, entry, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: {
    ...process.env,
    PHOENIX_CLI: "1",
  },
})

child.on("error", (error) => {
  console.error(`Failed to launch Phoenix via ${bunBin}: ${error.message}`)
  process.exit(1)
})

child.on("exit", (code, signal) => {
  if (signal) return process.kill(process.pid, signal)
  process.exit(typeof code === "number" ? code : 0)
})
