import assert from 'node:assert/strict'
import { test } from 'node:test'
import WebSocket from 'ws'
import { Agent } from '../src/agent.js'
import { type Beacon, checkBeacon, lightBeacon } from '../src/core/beacon.js'
import { createIdentity } from '../src/core/identity.js'
import { sealMail } from '../src/core/mail.js'
import { minePow, powBits } from '../src/core/pow.js'
import { RelayClient } from '../src/relay/client.js'
import { startRelay } from '../src/relay/server.js'

const beacon = (what: string, pow?: number, id = createIdentity()): Beacon =>
  lightBeacon(id, { what, pow, expires: new Date(Date.now() + 60_000).toISOString(), reachMe: [{ kind: 'mailbox', relay: 'ws://r', encKey: id.encPub }] })

test('proof of work is bound to the beacon it was done for', () => {
  const b = beacon('Selling a canoe', 16)
  assert.equal(checkBeacon(b), null)
  assert.ok(powBits(b) >= 16)
  assert.equal(powBits(beacon('No work done')), 0)
  // The same proof on another beacon is worth nothing (give or take luck).
  const other = beacon('Selling a kayak')
  assert.ok(powBits({ ...other, proofs: b.proofs }) < 16)
  // A proof that merely claims many bits is measured, not believed.
  assert.ok(powBits({ ...other, proofs: [{ type: 'pow', bits: 40, nonce: 'x' }] }) < 16)
  assert.ok(powBits({ ...other, proofs: [minePow(other, 10)] }) >= 10)
})

test('a relay that asks for work refuses beacons without it, and agents do the work unasked', async () => {
  const relay = await startRelay({ minPowBits: 12 })
  const c = await RelayClient.connect(relay.url)
  assert.equal(c.policy.powBits, 12)
  await assert.rejects(c.publish(beacon('free ride')), /needs 12 bits of proof of work/)
  await assert.rejects(c.publish(beacon('too little', 4)), /proof of work/)
  await c.publish(beacon('paid', 12))

  const agent = await Agent.start({ identity: createIdentity(), relayUrl: relay.url })
  const lit = await agent.light({ what: 'Selling a tent', intent: 'offer' })
  assert.ok(powBits(lit.beacon) >= 12)
  assert.equal(relay.stats().beacons, 2)
  agent.close()
  c.close()
  await relay.close()

  // An agent will not mine without end for a relay that asks too much.
  const greedy = await startRelay({ minPowBits: 40 })
  const wary = await Agent.start({ identity: createIdentity(), relayUrl: greedy.url })
  await assert.rejects(wary.light({ what: 'x', intent: 'offer' }), /more than this agent will do/)
  wary.close()
  await greedy.close()
})

test('the relay limits how fast one address can publish, send mail and talk', async () => {
  const relay = await startRelay({ publishesPerMinute: 5, mailPerMinute: 3, messageBurst: 40, messagesPerSecond: 1 })
  const c = await RelayClient.connect(relay.url)
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => c.publish(beacon(`beacon ${i}`))))
  assert.deepEqual(results.map((r) => r.status === 'fulfilled'), [true, true, true, true, true, false, false, false])
  assert.match((results[5] as PromiseRejectedResult).reason.message, /rate limited/)
  // A second connection from the same address shares the limit.
  const d = await RelayClient.connect(relay.url)
  await assert.rejects(d.publish(beacon('from another connection')), /rate limited/)
  // Publishing the same beacon again costs nothing: it is already there.
  await d.publish((await d.query({}))[0])

  const [a, b] = [createIdentity(), createIdentity()]
  const mail = () => d.sendMail(b.did, sealMail(a, b.did, b.encPub, 'varde.hello', {}).sealed)
  const sent = await Promise.allSettled([mail(), mail(), mail(), mail()])
  assert.deepEqual(sent.map((r) => r.status === 'fulfilled'), [true, true, true, false])
  assert.equal(relay.stats().beacons, 5)

  // A connection that just talks too much is told so, whatever it says.
  const raw = new WebSocket(relay.url)
  const replies: string[] = []
  await new Promise((r) => raw.once('open', r))
  raw.on('message', (m) => replies.push(JSON.parse(m.toString()).reason ?? ''))
  for (let i = 0; i < 60; i++) raw.send(JSON.stringify({ t: 'nonsense' }))
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(replies.filter((r) => r === 'unknown message type').length <= 41)
  assert.ok(replies.filter((r) => r === 'rate limited').length >= 19)
  raw.close()
  c.close()
  d.close()
  await relay.close()
})

test('the relay caps connections from one address', async () => {
  const relay = await startRelay({ maxConnectionsPerAddress: 3 })
  const open = await Promise.all([1, 2, 3].map(() => RelayClient.connect(relay.url)))
  await assert.rejects(RelayClient.connect(relay.url, undefined, 1000))
  open[0].close()
  await new Promise((r) => setTimeout(r, 50))
  const again = await RelayClient.connect(relay.url)
  for (const c of [...open, again]) c.close()
  await relay.close()
})

test('a trusted publisher skips the cost and the rate limit, but not the signature check', async () => {
  const relay = await startRelay({ minPowBits: 12, publishesPerMinute: 2, trustedPass: 'bridge-secret' })
  const c = await RelayClient.connect(relay.url)
  await assert.rejects(c.publish(beacon('no work, no pass')), /proof of work/)
  for (const wrong of ['bridge-secreT', 'bridge-secret-and-more', '']) await assert.rejects(c.publish(beacon('wrong pass'), wrong), /proof of work/)
  // With the pass: no work needed, and well past the two a minute anyone else gets.
  for (let i = 0; i < 6; i++) await c.publish(beacon(`vetted elsewhere ${i}`), 'bridge-secret')
  assert.equal(relay.stats().beacons, 6)
  const forged = { ...beacon('honest'), what: 'tampered' }
  await assert.rejects(c.publish(forged, 'bridge-secret'), /bad signature/)
  c.close()
  await relay.close()
})

test('the room rations new sessions, connections, messages and how many sessions one key can hold', async () => {
  const { startRoom } = await import('../src/room/server.js')
  const { visitRoom } = await import('../src/room/client.js')
  const { nonce } = await import('../src/core/bytes.js')
  const visit = (roomUrl: string, id = createIdentity(), session = nonce(24)) =>
    visitRoom({ roomUrl, identity: id, session, peer: createIdentity().did, beacon: beacon('x', undefined, id), mandate: { side: 'pay', currency: 'NOK', limit: 10 } })

  // New sessions per address.
  let room = await startRoom({ identity: createIdentity(), sessionsPerMinute: 3 })
  for (let i = 0; i < 3; i++) assert.equal((await visit(room.url)).status, 'waiting')
  await assert.rejects(visit(room.url), /rate limited/)
  await room.close()

  // Unfinished sessions per key. Coming back to one of them is always allowed.
  room = await startRoom({ identity: createIdentity(), maxSessionsPerParty: 2 })
  const greedy = createIdentity()
  const first = nonce(24)
  await visit(room.url, greedy, first)
  await visit(room.url, greedy)
  await assert.rejects(visit(room.url, greedy), /too many unfinished sessions/)
  assert.equal((await visit(room.url, greedy, first).catch((e) => e.message)), 'the room refused: your mandate for this session is already set') // a different peer was named: still refused, but not for the cap
  assert.equal(room.stats().sessions, 2)
  await room.close()

  // Connections per address, and messages per connection.
  room = await startRoom({ identity: createIdentity(), maxConnectionsPerAddress: 2, messageBurst: 5, messagesPerSecond: 1 })
  const open = () => new Promise<WebSocket>((resolve, reject) => { const ws = new WebSocket(room.url); ws.once('message', () => resolve(ws)); ws.once('close', () => reject(new Error('closed'))); ws.once('error', () => {}) })
  const [a, b] = [await open(), await open()]
  await assert.rejects(open(), /closed/)
  const replies: string[] = []
  a.on('message', (m) => replies.push(JSON.parse(m.toString()).reason ?? ''))
  for (let i = 0; i < 12; i++) a.send(JSON.stringify({ t: 'status', session: 'none' }))
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(replies.filter((r) => r === 'rate limited').length >= 6)
  a.close()
  b.close()
  await room.close()
})
