// Hold one output directory lookup while the test releases the tab on a separate CLI connection.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import net from "node:net"

if (process.argv.includes("__daemon")) {
  const realpath = fs.realpath
  fs.realpath = (path, ...args) => {
    if (path !== process.env.STRIDER_VIDEO_DIRECTORY) return realpath(path, ...args)
    net.connect(process.env.STRIDER_VIDEO_BARRIER).once("end", () => realpath(path, ...args)).resume()
  }
  syncBuiltinESMExports()
}
