// Reads of the open project's stored rows (its IndexedDB), as expressions to run in the page.
const openDb = `const id = new URL(location.href).searchParams.get("projectId")
  const db = await new Promise((resolve, reject) => { const request = indexedDB.open("daw-browser-project-" + id); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })`

// One stored row's value (null when absent): what an interaction really changed, as the app wrote it.
export const rowExpression = (kind: string, id: string) => `(async () => {
  ${openDb}
  const row = await new Promise((resolve) => { const request = db.transaction("entities").objectStore("entities").get([${JSON.stringify(kind)}, ${JSON.stringify(id)}]); request.onsuccess = () => resolve(request.result) })
  db.close()

  return row?.value ?? null
})()`

// A fingerprint of every stored row of a kind, to tell that something in it changed.
export const digestExpression = (kind: string) => `(async () => {
  ${openDb}
  const rows = await new Promise((resolve) => { const request = db.transaction("entities").objectStore("entities").getAll(); request.onsuccess = () => resolve(request.result) })
  db.close()
  const text = rows.filter((row) => row.kind === ${JSON.stringify(kind)}).map((row) => JSON.stringify(row.value)).join("|")
  let hash = 5381
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0

  return hash
})()`
