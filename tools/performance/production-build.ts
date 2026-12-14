import { readdir } from "node:fs/promises"
import path from "node:path"

export const root = path.resolve(import.meta.dir, "../..")
export const client = path.join(root, "dist/client")

// NODE_ENV is "test" under bun test, which would make Vite emit the development build.
export const buildProduction = async () => {
  const build = Bun.spawn(["bun", "run", "build"], { cwd: root, env: { ...process.env, NODE_ENV: "production" }, stdout: "ignore", stderr: "inherit" })

  if (await build.exited !== 0) throw new Error("bun run build failed.")
}

export const builtAssets = async () =>
  (await readdir(path.join(client, "assets"))).filter((name) => name.endsWith(".js") || name.endsWith(".css")).map((name) => `/assets/${name}`)

// dist/client over http with the auth endpoints answering "signed out" and every other /api route missing, so the app starts as a local-only user.
export const serveBuild = () => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)

    if (pathname === "/api/auth/get-session") return Response.json(null)

    if (pathname === "/api/convex-auth/token") return new Response('{"token":null}', { status: 401 })

    if (pathname.startsWith("/api/")) return new Response("Not found", { status: 404 })
    const file = Bun.file(path.join(client, pathname))

    if (pathname !== "/" && await file.exists()) return new Response(file)

    return new Response(Bun.file(path.join(client, "index.html")), { headers: { "content-type": "text/html" } })
  },
})
