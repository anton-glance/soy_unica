import { createServer, type IncomingMessage, type Server } from 'node:http'

/**
 * Un Google Drive (y su OAuth) de mentiras, en memoria, para probar el respaldo
 * sin cuenta ni red: responde a lo mismo que el Worker le pide a Google
 * (worker/lib/gdrive.ts). Además tiene dos rutas propias para las pruebas:
 *
 *   GET  /__tree           cada carpeta y archivo con su ruta y si está en la papelera
 *   POST /__trash?path=…   manda a la papelera lo que esté en esa ruta (como la dueña)
 */

interface Node { id: string; name: string; mimeType: string; parents: string[]; trashed: boolean }

const FOLDER = 'application/vnd.google-apps.folder'

export function startFakeDrive(): Promise<{ server: Server; port: number }> {
  const nodes = new Map<string, Node>()
  let seq = 0
  const newId = () => `f${++seq}`

  const pathOf = (node: Node): string => {
    const parent = node.parents[0]
    if (!parent || parent === 'root') return node.name
    const p = nodes.get(parent)
    return p ? `${pathOf(p)}/${node.name}` : node.name
  }
  // En papelera si él o alguno de sus padres lo está (como en Drive).
  const inTrash = (node: Node): boolean => {
    if (node.trashed) return true
    const parent = node.parents[0] && nodes.get(node.parents[0])
    return parent ? inTrash(parent) : false
  }
  const removeTree = (id: string) => {
    for (const n of [...nodes.values()]) if (n.parents.includes(id)) removeTree(n.id)
    nodes.delete(id)
  }
  const body = (req: IncomingMessage) => new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
  const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const send = (status: number, data: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    const raw = await body(req)
    const p = url.pathname

    if (p === '/token') {
      return send(200, { access_token: 'acceso', expires_in: 3600, refresh_token: 'renovar', id_token: `${b64url({})}.${b64url({ email: 'respaldo@ejemplo.com' })}.firma` })
    }
    if (p === '/revoke') return send(200, {})

    if (p === '/__tree') {
      return send(200, [...nodes.values()].map((n) => ({ id: n.id, path: pathOf(n), folder: n.mimeType === FOLDER, trashed: inTrash(n) })))
    }
    if (p === '/__trash') {
      const target = [...nodes.values()].find((n) => pathOf(n) === url.searchParams.get('path') && !inTrash(n))
      if (!target) return send(404, {})
      target.trashed = true
      return send(200, { id: target.id })
    }

    // Buscar una carpeta por nombre dentro de otra.
    if (req.method === 'GET' && p === '/drive/v3/files') {
      const q = url.searchParams.get('q') ?? ''
      const name = /name = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, '$1')
      const parent = /'([^']+)' in parents/.exec(q)?.[1]
      const found = [...nodes.values()].filter((n) => n.name === name && n.parents.includes(parent ?? '') && n.mimeType === FOLDER && !n.trashed)
      return send(200, { files: found.slice(0, 1).map((n) => ({ id: n.id })) })
    }
    if (req.method === 'POST' && p === '/drive/v3/files') {
      const meta = JSON.parse(raw.toString()) as { name: string; mimeType: string; parents: string[] }
      const node: Node = { id: newId(), name: meta.name, mimeType: meta.mimeType, parents: meta.parents, trashed: false }
      nodes.set(node.id, node)
      return send(200, { id: node.id })
    }
    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(p)
    if (fileMatch) {
      const node = nodes.get(fileMatch[1] as string)
      if (!node) return send(404, { error: { message: 'File not found' } })
      if (req.method === 'GET') return send(200, { trashed: node.trashed })
      if (req.method === 'DELETE') { removeTree(node.id); res.writeHead(204); return res.end() }
      if (req.method === 'PATCH') {
        const add = url.searchParams.get('addParents')
        const remove = url.searchParams.get('removeParents')
        if (add) node.parents = [...node.parents.filter((x) => x !== remove), add]
        const meta = raw.length ? JSON.parse(raw.toString()) as { trashed?: boolean } : {}
        if (meta.trashed !== undefined) node.trashed = meta.trashed
        return send(200, { id: node.id })
      }
    }

    // Subidas: nueva (multipart) o reemplazo del contenido.
    if (req.method === 'POST' && p === '/upload/drive/v3/files') {
      const text = raw.toString('latin1')
      const meta = JSON.parse(/\{"name"[^\r\n]*\}/.exec(Buffer.from(text, 'latin1').toString('utf8'))?.[0] ?? '{}') as { name: string; parents: string[] }
      if (!meta.parents?.every((id) => id === 'root' || nodes.has(id))) return send(404, { error: { message: 'Parent not found' } })
      const node: Node = { id: newId(), name: meta.name, mimeType: 'application/octet-stream', parents: meta.parents, trashed: false }
      nodes.set(node.id, node)
      return send(200, { id: node.id })
    }
    const uploadMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(p)
    if (uploadMatch && req.method === 'PATCH') {
      const node = nodes.get(uploadMatch[1] as string)
      if (!node) return send(404, { error: { message: 'File not found' } })
      return send(200, { id: node.id, trashed: inTrash(node) })
    }

    send(404, { error: { message: `fake drive: ${req.method} ${p}` } })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: typeof address === 'object' && address ? address.port : 0 })
    })
  })
}
