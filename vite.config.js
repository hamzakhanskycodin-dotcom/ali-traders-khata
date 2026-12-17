import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import fs from 'node:fs'
import path from 'node:path'

// Reads .env, .env.local, .env.[mode], .env.[mode].local (later files win) straight from disk and
// puts the NON-EMPTY values into process.env for the api functions. Vite's own loadEnv() is not used on
// purpose: it lets values already in process.env beat the files, so an empty value copied on an earlier
// start (before you filled it in) would survive every restart and keep saying "Missing environment variables".
function loadServerEnv(mode) {
  const values = {}
  for (const name of ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]) {
    const file = path.join(process.cwd(), name)
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
      if (!m) continue
      let value = m[2]
      if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1)
      values[m[1]] = value
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (value) process.env[key] = value
    else delete process.env[key]
  }
}

// Dev only. Vercel runs the files in /api as serverless functions, but plain `vite` does not, so
// without this the reset-password buttons get a 404 on http://localhost:5173.
// This serves /api/<name> from api/<name>.js and reads server-only keys (BREVO_API_KEY,
// OTP_SECRET, SUPABASE_SERVICE_ROLE_KEY, ...) from .env.local. Never shipped in the production build.
function localVercelApi(mode) {
  return {
    name: 'local-vercel-api',
    apply: 'serve',
    configureServer(server) {
      loadServerEnv(mode)

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url, 'http://localhost')
        const match = url.pathname.match(/^\/api\/([A-Za-z0-9_-]+)$/)
        if (!match) return next()
        const file = path.join(process.cwd(), 'api', `${match[1]}.js`)
        if (!fs.existsSync(file)) return next()

        try {
          let raw = ''
          for await (const chunk of req) raw += chunk
          req.query = Object.fromEntries(url.searchParams)
          req.body = raw
          if (raw && String(req.headers['content-type'] || '').includes('json')) {
            try { req.body = JSON.parse(raw) } catch { /* leave as text */ }
          }
          res.status = (code) => { res.statusCode = code; return res }
          res.json = (obj) => {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify(obj))
            return res
          }
          res.send = (data) => { res.end(data); return res }

          const mod = await server.ssrLoadModule(file)
          await mod.default(req, res)
        } catch (err) {
          console.error(`[local api] /api/${match[1]} crashed:`, err)
          if (!res.headersSent) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: `Server error: ${err.message}` }))
          }
        }
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), localVercelApi(mode)],
}))
