#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const requireFromBackend = createRequire(`${process.env.BACKEND_DIR}/package.json`)
const { io } = requireFromBackend('socket.io-client')
const mongoose = requireFromBackend('mongoose')

const REPLICA_1 = process.env.REPLICA_1_URL
const REPLICA_2 = process.env.REPLICA_2_URL
const MONGO_URI = process.env.MONGO_URI
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN
const PASSWORD = 'So-Passw0rd!aA1'
const WAIT_MS = 10_000

const results = []

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const randomIp = () => `10.${1 + Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`

class Client {
  constructor(base) {
    this.base = base
    this.ip = randomIp()
    this.jar = new Map()
  }

  absorb(response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair = ''] = raw.split(';')
      const index = pair.indexOf('=')
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (value === '') this.jar.delete(name)
      else this.jar.set(name, value)
    }
  }

  cookie(name) {
    return this.jar.get(name)
  }

  async call(method, path, json) {
    const headers = {
      'user-agent': `SdtScaleOut/${this.ip}`,
      'x-forwarded-for': this.ip,
      cookie: [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '),
    }
    if (json !== undefined) headers['content-type'] = 'application/json'
    if (method !== 'GET' && this.jar.has('csrf_token')) headers['x-csrf-token'] = this.jar.get('csrf_token')
    const response = await fetch(`${this.base}/api/v1${path}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: 'manual',
    })
    this.absorb(response)
    const text = await response.text()
    let body = text
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = text
    }
    return { status: response.status, body }
  }

  async graphql(query, variables) {
    const response = await this.call('POST', '/graphql', { query, variables })
    if (response.status !== 200 || response.body?.errors) {
      throw new Error(`graphql fallo (${response.status}): ${JSON.stringify(response.body).slice(0, 400)}`)
    }
    return response.body.data
  }
}

async function createUser(db, base) {
  const unique = randomUUID().replaceAll('-', '').slice(0, 10)
  const email = `so-${unique}@example.test`
  const displayName = `so_${unique}`
  const client = new Client(base)

  await client.call('GET', '/users/profile')
  if (!client.cookie('csrf_token')) throw new Error('no se obtuvo csrf_token antes del registro')
  const summaries = await client.graphql('query { legalDocumentSummaries { id acceptance } }')
  const accepted = []
  for (const document of summaries.legalDocumentSummaries.filter((entry) => entry.acceptance === 'required')) {
    const rendered = await client.graphql('query($id: String!) { legalDocument(id: $id, locale: "es") { version contentHash } }', {
      id: document.id,
    })
    accepted.push({ documentId: document.id, version: rendered.legalDocument.version, contentHash: rendered.legalDocument.contentHash })
  }

  const registered = await client.call('POST', '/auth/register', {
    email,
    password: PASSWORD,
    displayName,
    uiLanguage: 'es',
    members: [{ name: 'Integrante', age: 30, gender: 'female', nameIsPublic: true }],
    profileType: 'single_woman',
    adultConfirmed: true,
    legal: { locale: 'es', documents: accepted, sensitiveData: true, marketing: false },
  })
  if (![200, 201].includes(registered.status)) {
    throw new Error(`POST /auth/register respondio ${registered.status}: ${JSON.stringify(registered.body)}`)
  }

  const now = new Date()
  const updated = await db.collection('users').updateOne(
    { email },
    {
      $set: {
        'registration.status': 'approved',
        'registration.completedStep': 4,
        'registration.submittedAt': now,
        'registration.reviewedAt': now,
        isEmailVerified: true,
      },
    },
  )
  if (updated.matchedCount !== 1) throw new Error(`no existe el usuario ${email}`)
  const user = await db.collection('users').findOne({ email }, { projection: { _id: 1 } })
  await db.collection('profiles').updateOne({ owner: user._id }, { $unset: { awaitingApproval: '' } })
  const profile = await db.collection('profiles').findOne({ owner: user._id }, { projection: { _id: 1 } })

  const login = await client.call('POST', '/auth/login', { email, password: PASSWORD })
  if (![200, 201].includes(login.status)) throw new Error(`POST /auth/login respondio ${login.status}: ${JSON.stringify(login.body)}`)
  const accessToken = client.cookie('access_token')
  if (!accessToken) throw new Error('el login no entrego la cookie access_token')
  const warmup = await client.call('GET', '/users/profile')
  if (!client.cookie('csrf_token')) throw new Error(`no se obtuvo csrf_token (GET /users/profile respondio ${warmup.status})`)

  return { email, client, accessToken, userId: String(user._id), profileId: String(profile._id) }
}

function connectSocket(base, namespace, token) {
  return new Promise((resolve, reject) => {
    const socket = io(`${base}${namespace}`, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token },
      extraHeaders: { origin: FRONTEND_ORIGIN },
    })
    const timer = setTimeout(() => reject(new Error(`conexion a ${base}${namespace} sin respuesta`)), WAIT_MS)
    socket.on('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.on('connect_error', (error) => {
      clearTimeout(timer)
      reject(new Error(`conexion a ${base}${namespace} rechazada: ${error.message}`))
    })
  })
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack de ${event} sin respuesta`)), WAIT_MS)
    socket.emit(event, payload, (ack) => {
      clearTimeout(timer)
      resolve(ack)
    })
  })
}

function waitForEvent(socket, event, predicate, timeoutMs = WAIT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler)
      reject(new Error(`el evento ${event} no llego en ${timeoutMs} ms`))
    }, timeoutMs)
    const handler = (data) => {
      if (!predicate(data)) return
      clearTimeout(timer)
      socket.off(event, handler)
      resolve(data)
    }
    socket.on(event, handler)
  })
}

async function check(name, action) {
  const started = Date.now()
  try {
    const detail = await action()
    const elapsed = Date.now() - started
    results.push({ name, ok: true, elapsed, detail })
    console.log(`PASS  ${name} (${elapsed} ms)${detail ? ` - ${detail}` : ''}`)
    return true
  } catch (error) {
    const elapsed = Date.now() - started
    results.push({ name, ok: false, elapsed, detail: error.message })
    console.log(`FAIL  ${name} (${elapsed} ms) - ${error.message}`)
    return false
  }
}

async function main() {
  const sockets = []
  const connection = await mongoose.createConnection(MONGO_URI, { serverSelectionTimeoutMS: 5000 }).asPromise()
  const db = connection.db
  try {
    console.log(`replica 1: ${REPLICA_1}  replica 2: ${REPLICA_2}`)

    let author
    let fan
    const ready = await check('preparar autor y fan (registro por la replica 1)', async () => {
      author = await createUser(db, REPLICA_1)
      fan = await createUser(db, REPLICA_1)
      return `autor ${author.profileId}, fan ${fan.profileId}`
    })
    if (!ready) return

    let postId
    await check('el autor publica un post publico en la replica 1', async () => {
      const data = await author.client.graphql(
        'mutation($input: CreatePostInput!) { createPost(input: $input) { id } }',
        { input: { caption: `post de escalado ${randomBytes(3).toString('hex')}`, visibility: 'Public' } },
      )
      postId = data.createPost.id
      return `post ${postId}`
    })
    if (!postId) return

    let authorRealtime
    const joined = await check('el autor se conecta a /realtime en la replica 2 y entra a post:<id>', async () => {
      authorRealtime = await connectSocket(REPLICA_2, '/realtime', author.accessToken)
      sockets.push(authorRealtime)
      const ack = await emitWithAck(authorRealtime, 'room:join', { room: `post:${postId}` })
      if (!ack?.ok) throw new Error(`room:join rechazado: ${JSON.stringify(ack)}`)
    })
    if (!joined) return

    await check('like en replica 1 -> post:counters con likesCount 1 en replica 2', async () => {
      const arrival = waitForEvent(authorRealtime, 'post:counters', (data) => data.postId === postId && data.likesCount === 1)
      arrival.catch(() => undefined)
      const started = Date.now()
      const data = await fan.client.graphql('mutation($id: ID!) { togglePostLike(id: $id) { liked likesCount } }', { id: postId })
      if (data.togglePostLike.likesCount !== 1) throw new Error(`el like no quedo registrado: ${JSON.stringify(data)}`)
      const counters = await arrival
      return `likesCount=${counters.likesCount} commentsCount=${counters.commentsCount} ${Date.now() - started} ms tras la mutacion`
    })

    await check('comentario en replica 1 -> post:counters con commentsCount 1 en replica 2', async () => {
      const arrival = waitForEvent(authorRealtime, 'post:counters', (data) => data.postId === postId && data.commentsCount === 1)
      arrival.catch(() => undefined)
      const started = Date.now()
      await fan.client.graphql('mutation($id: ID!, $input: CreatePostCommentInput!) { addPostComment(id: $id, input: $input) { id } }', {
        id: postId,
        input: { content: 'comentario entre replicas' },
      })
      const counters = await arrival
      return `likesCount=${counters.likesCount} commentsCount=${counters.commentsCount} ${Date.now() - started} ms tras la mutacion`
    })

    let conversationId
    await check('el fan abre una conversacion con el autor (replica 1)', async () => {
      const data = await fan.client.graphql('mutation($profileId: ID!) { openChatConversation(profileId: $profileId) { id } }', {
        profileId: author.profileId,
      })
      conversationId = data.openChatConversation.id
      return `conversacion ${conversationId}`
    })
    if (!conversationId) return

    let authorChat
    let fanChat
    const chatReady = await check('sockets /chat: fan en replica 1, autor en replica 2', async () => {
      authorChat = await connectSocket(REPLICA_2, '/chat', author.accessToken)
      fanChat = await connectSocket(REPLICA_1, '/chat', fan.accessToken)
      sockets.push(authorChat, fanChat)
      await sleep(800)
    })
    if (!chatReady) return

    await check('chat:message enviado en replica 1 llega al destinatario en replica 2', async () => {
      const content = `hola entre replicas ${randomBytes(3).toString('hex')}`
      const arrival = waitForEvent(authorChat, 'chat:message', (message) => message.content === content)
      arrival.catch(() => undefined)
      const started = Date.now()
      const ack = await emitWithAck(fanChat, 'chat:message', { conversationId, type: 'text', content })
      if (!ack?.ok) throw new Error(`chat:message rechazado: ${JSON.stringify(ack)}`)
      await arrival
      const delivered = ack.data?.deliveredAt ? 'marcado entregado (presencia entre replicas)' : 'SIN marca de entrega'
      if (!ack.data?.deliveredAt) throw new Error(`el mensaje llego pero ${delivered}`)
      return `${Date.now() - started} ms; ${delivered}`
    })
  } finally {
    for (const socket of sockets) socket.close()
    await connection.close().catch(() => undefined)
  }
}

try {
  await main()
} catch (error) {
  results.push({ name: 'verificador', ok: false, elapsed: 0, detail: error.stack ?? String(error) })
  console.log(`FAIL  verificador - ${error.stack ?? error}`)
}

const failed = results.filter((entry) => !entry.ok)
console.log('')
console.log(`RESUMEN: ${results.length - failed.length}/${results.length} comprobaciones superadas`)
console.log(failed.length === 0 ? 'RESULTADO: PASS' : 'RESULTADO: FAIL')
process.exit(failed.length === 0 ? 0 : 1)
