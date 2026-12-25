import assert from "node:assert/strict";
import { openNewDirectoryFile } from "../lib/directory-download-destination.ts";

const files = new Map([["exists.txt", "original"]]);
const directory = {
  async getFileHandle(name, options) {
    if (!files.has(name)) {
      if (!options?.create) throw new DOMException("Missing", "NotFoundError");
      files.set(name, "");
    }
    return { async createWritable() { return { async write(value) { files.set(name, value); } }; } };
  },
};
await assert.rejects(openNewDirectoryFile(directory, "exists.txt"), /already exists/);
assert.equal(files.get("exists.txt"), "original");
const writer = await openNewDirectoryFile(directory, "new.txt");
await writer.write("new content");
assert.equal(files.get("new.txt"), "new content");
await assert.rejects(openNewDirectoryFile({ async getFileHandle() { throw new DOMException("Denied", "NotAllowedError"); } }, "denied"), { name: "NotAllowedError" });
console.log("Directory download tests passed");
