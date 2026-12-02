import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Agent, type AgentOptions, type AgentState } from '../src/agent.js'
import { b64u, sha256 } from '../src/core/bytes.js'
import { createIdentity, didFromP256 } from '../src/core/identity.js'
import { type Quote, type StandingOffer, type StandingOfferRequest, approveQuote, checkQuote, checkReceipt, checkStanding, endorseStanding, signStanding, standingChallenge } from '../src/core/receipt.js'
import { type Relay, startRelay } from '../src/relay/server.js'
import { commitQuote, depositStanding } from '../src/room/client.js'
import { type Room, startRoom } from '../src/room/server.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let relay: Relay
let room: Room
const agents: Agent[] = []
const agent = async (o: Partial<AgentOptions> = {}) => {
  const a = await Agent.start({ identity: createIdentity(), relayUrl: relay.url, rooms: [room.url], ...o })
  agents.push(a)
  return a
}
const table = { side: 'receive' as const, currency: 'NOK', price: 200, conditions: { time: '19:00', partySize: 2 } }
before(async () => {
  relay = await startRelay()
  room = await startRoom({ identity: createIdentity() })
})
after(async () => {
  for (const a of agents) a.close()
  await room.close()
  await relay.close()
})

test('a restaurant takes bookings with nobody there: two tables, three diners', async () => {
  let saved: AgentState | undefined
  const store = { load: () => saved, save: (s: AgentState) => void (saved = JSON.parse(JSON.stringify(s))) }
  const identity = createIdentity()
  const restaurant = await Agent.start({ identity, relayUrl: relay.url, rooms: [room.url], store })
  const { id, beacon } = await restaurant.light({ what: 'Table for two at 19:00, deposit 200', intent: 'offer', firm: { ...table, count: 2 } })
  assert.deepEqual(beacon.firm, { room: room.url, ...table })
  // The restaurant closes its laptop. Nothing of the restaurant's is running from here on.
  restaurant.close()

  const diners = [await agent(), await agent(), await agent()]
  const found = (await diners[0].find(id))!
  const first = await diners[0].take(found)
  assert.deepEqual([first.state, first.quote.terms, first.quote.serial], ['quoted', { price: 200, currency: 'NOK', conditions: { time: '19:00', partySize: 2 } }, 1])
  assert.equal(checkQuote(first.quote), null)
  // The quote carries two signatures, not three: the restaurant's yes is the offer it signed beforehand.
  assert.deepEqual(Object.keys(first.quote.sigs).sort(), [diners[0].did, room.did].sort())
  const done = await diners[0].commit(first.quote.session)
  assert.equal(done.state, 'agreed')
  assert.equal(checkReceipt(done.receipt!), null)
  assert.deepEqual(done.receipt!.approvals.map((a) => a.party), [diners[0].did])

  assert.equal((await diners[1].commit((await diners[1].take(found)).quote.session)).state, 'agreed')
  // The third finds the tables gone.
  await assert.rejects(diners[2].take(found), /none left/)

  // The restaurant opens again and learns what was booked.
  const back = await Agent.start({ identity, relayUrl: relay.url, rooms: [room.url], store })
  agents.push(back)
  const news = await back.news()
  assert.deepEqual(news.quotes.map((q) => q.state), ['agreed', 'agreed'])
  assert.equal(back.receipts.length, 2)
  assert.ok(back.receipts.every((r) => checkReceipt(r) === null))
  assert.deepEqual(back.receipts.map((r) => r.quote.parties[1].did).sort(), [diners[0].did, diners[1].did].sort())
  assert.equal((await back.news()).quotes.length, 0)
})

test('a quote holds a place while the taker decides, and gives it back if they do not', async () => {
  const brief = await startRoom({ identity: createIdentity(), firmHoldMs: 400 })
  const seller = await agent({ rooms: [brief.url] })
  const { beacon } = await seller.light({ what: 'One concert ticket', intent: 'offer', firm: { side: 'receive', currency: 'NOK', price: 500, count: 1 } })
  const [a, b, c] = [await agent(), await agent(), await agent()]

  const held = await a.take(beacon)
  await assert.rejects(b.take(beacon), /none left/)
  // The first taker lets it go. The place is free at once.
  await a.withdraw(held.quote.session)
  const second = await b.take(beacon)
  await assert.rejects(c.take(beacon), /none left/)
  // The second never commits. The hold runs out, and its late commit is refused.
  await sleep(1300)
  await assert.rejects(b.commit(second.quote.session), /lapsed/)
  assert.equal((await c.commit((await c.take(beacon)).quote.session)).state, 'agreed')
  await assert.rejects(a.take(beacon), /none left/)
  await brief.close()
})

test('the taker is held to its own limit and its own owner, as in any deal', async () => {
  const seller = await agent()
  const { beacon } = await seller.light({ what: 'Guided tour', intent: 'offer', firm: { side: 'receive', currency: 'NOK', price: 800, count: 5 } })

  await assert.rejects((await agent()).take(beacon, { limit: 500 }), /outside your mandate/)

  const owner = createIdentity()
  const careful = await agent({ owner: owner.did })
  const held = await careful.take(beacon, { limit: 1000 })
  assert.equal(held.quote.parties.find((p) => p.did === careful.did)!.approver, owner.did)
  await assert.rejects(careful.commit(held.quote.session), /owner's approval/)
  await assert.rejects(commitQuote(room.url, held.quote, approveQuote(careful.identity, held.quote, careful.did)), /not signed by the key/)
  const done = await careful.commit(held.quote.session, approveQuote(owner, held.quote, careful.did))
  assert.equal(checkReceipt(done.receipt!), null)

  // The side that made the offer cannot back out of a quote made on it. The taker can.
  const other = await agent()
  const q = await other.take(beacon)
  await seller.news()
  await assert.rejects(seller.withdraw(q.quote.session), /firm offer cannot be withdrawn/)
  assert.equal((await other.withdraw(q.quote.session)).state, 'withdrawn')
  // Nobody takes their own offer, and a beacon that is not firm cannot be taken.
  await assert.rejects(seller.take(beacon), /your own beacon/)
  const plain = await seller.light({ what: 'Something to haggle over', intent: 'offer' })
  await assert.rejects(other.take(plain.beacon), /not a firm offer/)
})

test('nobody can make an offer in another agent\'s name, and a room cannot invent a deal on one', async () => {
  const victim = await agent()
  const { id, beacon } = await victim.light({ what: 'A plain beacon, nothing firm about it', intent: 'offer' })
  const mallory = createIdentity()
  const forged = (o: Partial<StandingOffer>) => ({ ...signStanding(mallory, { beacon: id, party: victim.did, side: 'receive', terms: { price: 1, currency: 'NOK' }, count: 99, validUntil: beacon.expires }), ...o })
  // Signed by Mallory, naming the victim as the party: the victim has not endorsed it.
  assert.equal(checkStanding(forged({})), 'the agent named in the offer has not endorsed it')
  await assert.rejects(depositStanding(room.url, forged({})), /not endorsed/)
  await assert.rejects(depositStanding(room.url, forged({ partySig: 'AAAA' })), /not endorsed/)
  // Claiming to be signed by the victim does not work either.
  await assert.rejects(depositStanding(room.url, forged({ by: victim.did })), /bad signature/)

  // A real offer cannot be replaced by anyone but its signer.
  const seller = await agent()
  const real = await seller.light({ what: 'Tickets', intent: 'offer', firm: { side: 'receive', currency: 'NOK', price: 300, count: 1 } })
  const takeover = signStanding(mallory, { beacon: real.id, party: mallory.did, side: 'receive', terms: { price: 1, currency: 'NOK' }, count: 99, validUntil: real.beacon.expires })
  await assert.rejects(depositStanding(room.url, takeover), /already a firm offer/)

  // A quote on a standing offer is only valid if it says exactly what the offer says.
  const q = (await (await agent()).take(real.beacon)).quote
  assert.equal(checkQuote(q), null)
  const bent: [string, Quote, RegExp][] = [
    ['a different price', { ...q, terms: { price: 1, currency: 'NOK' } }, /terms differ|signature/],
    ['a different offer swapped in', { ...q, standing: takeover }, /does not belong|signature/],
    ['the offer removed', (({ standing: _s, serial: _n, ...rest }) => rest as Quote)(q), /signature/],
    ['the count raised', { ...q, standing: { ...q.standing!, count: 50 } }, /bad signature/],
  ]
  for (const [what, quote, why] of bent) assert.match(checkQuote(quote) ?? 'accepted', why, what)
})

test('an owner can sign the offer with a passkey, and the agent endorses it', async () => {
  const restaurant = createIdentity()
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const request: StandingOfferRequest = {
    v: 1, kind: 'varde.standing', beacon: 'b'.repeat(43), party: restaurant.did, by: didFromP256(publicKey), side: 'receive',
    terms: { price: 200, currency: 'NOK' }, count: 12, validUntil: new Date(Date.now() + 3_600_000).toISOString(), at: new Date().toISOString(),
  }
  const authenticatorData = Buffer.concat([sha256('kaupang.test'), Buffer.from([0x05, 0, 0, 0, 1])])
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: standingChallenge(request), origin: 'https://kaupang.test' }))
  const webauthn = { authenticatorData: b64u(authenticatorData), clientDataJSON: b64u(clientDataJSON), signature: b64u(sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey)) }
  const offer: StandingOffer = { ...request, webauthn, partySig: endorseStanding(restaurant, request) }
  assert.equal(checkStanding(offer), null)
  assert.equal(checkStanding({ ...offer, partySig: undefined }), 'the agent named in the offer has not endorsed it')
  assert.equal(checkStanding({ ...offer, count: 13 }), 'the agent named in the offer has not endorsed it')
  assert.match(checkStanding({ ...offer, webauthn: { ...webauthn, signature: b64u(Buffer.from('x')) } })!, /bad signature/)
  assert.equal(checkStanding(offer, Date.now() + 2 * 3_600_000), 'expired')
})

test('putting the beacon out closes the offer, and the offer survives the room restarting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'varde-firm-'))
  const dataFile = join(dir, 'room.json')
  const identity = createIdentity()
  let durable = await startRoom({ identity, dataFile })
  const port = durable.port
  const seller = await agent({ rooms: [durable.url] })
  const { id, beacon } = await seller.light({ what: 'Three places on a boat trip', intent: 'offer', firm: { side: 'receive', currency: 'NOK', price: 400, count: 3 } })
  await (await agent()).take(beacon).then((h) => agents.at(-1)!.commit(h.quote.session))

  await durable.close()
  durable = await startRoom({ identity, dataFile, port })
  // Two places are left after the restart, not three.
  const b = await agent()
  await b.commit((await b.take(beacon)).quote.session)
  const c = await agent()
  const last = await c.take(beacon)
  await assert.rejects((await agent()).take(beacon), /none left/)

  // The seller puts the beacon out. The quote already made stands; nobody new gets one.
  await seller.douse(id)
  assert.equal((await c.commit(last.quote.session)).state, 'agreed')
  const late = await agent()
  await assert.rejects(late.take(beacon), /none left|no firm offer/)
  assert.equal(await late.find(id), undefined)
  await durable.close()
  rmSync(dir, { recursive: true, force: true })
})
