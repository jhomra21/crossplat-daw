import { expect, test } from "bun:test"
import { budgetFailure, entryFiles } from "./bundle-report"

const html = `<script type="module" crossorigin src="/assets/index-a.js"></script>
<link rel="modulepreload" crossorigin href="/assets/solid-b.js">
<link rel="modulepreload" crossorigin href="/assets/src-c.js">
<link rel="stylesheet" crossorigin href="/assets/index.css">`

test("the entry graph is the module script plus its modulepreload links", () => {
  expect(entryFiles(html)).toEqual({ script: "/assets/index-a.js", preloads: ["/assets/solid-b.js", "/assets/src-c.js"] })
  expect(() => entryFiles("<html></html>")).toThrow("no module script")
})

test("the budget fails only above the limit", () => {
  const file = { file: "x", bytes: 1, gzipBytes: 100 }
  const report = { entry: file, entryGraph: { files: [file], bytes: 1, gzipBytes: 100 }, total: { files: 1, bytes: 1, gzipBytes: 100 } }

  expect(budgetFailure(report, { maxEntryGraphGzipBytes: 100, maxFirstOpenJsGzipBytes: 1 })).toBeUndefined()
  expect(budgetFailure(report, { maxEntryGraphGzipBytes: 99, maxFirstOpenJsGzipBytes: 1 })).toContain("over the 99 budget")
})
