import { verify as cryptoVerify } from 'node:crypto'
import { b64u, sha256, unb64u } from './bytes.js'
import { canonicalize } from './canonical.js'
import { type Identity, isApproverDid, isDid, isP256Did, p256FromDid, sign, signObject, signingBytes, verify, verifyObject } from './identity.js'

/**
 * A deal is made in two steps, so that a person can decide between them.
 *
 *   1. The negotiators agree, and the room issues a QUOTE: the terms and how
 *      long they stand. It is signed by both agents and the room, and it
 *      commits nobody.
 *   2. Each side sends an APPROVAL of the quote, signed by whoever the quote
 *      names as that side's approver, normally the owner. Once the room holds
 *      both, it issues the RECEIPT.
 *
 * Until then either side may send a WITHDRAWAL, and the quote lapses by
 * itself at `validUntil`.
 */

export interface QuoteParty {
  did: string
  side: 'pay' | 'receive'
  /** Id of the beacon that brought this party to the room, if it had one. */
  beacon?: string
  /**
   * The key that must sign this party's approval. It is the owner's key when
   * the mandate names one, and the agent's own key otherwise or when the
   * owner allowed the agent to commit at this price.
   */
  approver: string
}

export interface DealTerms {
  price: number
  currency: string
  /** Conditions beyond price that were part of the accepted offer. */
  conditions?: Record<string, string | number>
}

export interface QuoteBody {
  v: 1
  kind: 'varde.quote'
  room: string
  session: string
  parties: [QuoteParty, QuoteParty]
  terms: DealTerms
  turns: number
  at: string
  /** The quote can be approved until this time. */
  validUntil: string
  /**
   * Set when the quote was made on a firm offer. The party that made the
   * offer has then already agreed, by this signed offer, and neither signs the
   * quote nor approves it again.
   */
  standing?: StandingOffer
  /** Which deal on the standing offer this is, counted by the room from 1. */
  serial?: number
}

/** Negotiated terms that stand for a while. Signed by both agents and the room. */
export interface Quote extends QuoteBody {
  sigs: Record<string, string>
}

/**
 * One side's binding yes to a quote. Signed either with an Ed25519 key
 * (`sig`), or by a passkey (`webauthn`), which is how a person approves from
 * a phone with a key that never leaves it.
 */
export interface Approval {
  v: 1
  kind: 'varde.approval'
  quote: string
  party: string
  by: string
  at: string
  sig?: string
  webauthn?: WebAuthnAssertion
}

/** What a passkey returns when asked to sign. All fields base64url. */
export interface WebAuthnAssertion {
  authenticatorData: string
  clientDataJSON: string
  signature: string
}

export type ApprovalRequest = Omit<Approval, 'sig' | 'webauthn'>

/** One side's no. Signed by the agent: declining needs no owner. */
export interface Withdrawal {
  v: 1
  kind: 'varde.withdrawal'
  quote: string
  party: string
  at: string
  sig: string
}

/** A record of a completed deal: the quote, both approvals, and the room's signature over them. */
export interface Receipt {
  v: 1
  kind: 'varde.receipt'
  quote: Quote
  /** One from each party, except a party whose approval is the standing offer in the quote. */
  approvals: Approval[]
  at: string
  sig: string
}

/**
 * A firm offer: terms an approver has agreed to in advance, for up to `count`
 * takers. A room that holds one can make a deal with anyone who accepts
 * exactly these terms, with nobody on the offering side present. This is how
 * something that is always open, a restaurant taking bookings, takes part.
 *
 * Nobody negotiates on the owner's behalf: the owner, or whoever `by` is,
 * has signed the price, the conditions and how many times.
 */
export interface StandingOffer {
  v: 1
  kind: 'varde.standing'
  /** Id of the beacon this offer belongs to. */
  beacon: string
  /** The agent that lit the beacon. */
  party: string
  /** The key that signed, and so the approver of every deal made on it. */
  by: string
  side: 'pay' | 'receive'
  terms: DealTerms
  /** How many deals may be made on it. */
  count: number
  validUntil: string
  at: string
  sig?: string
  webauthn?: WebAuthnAssertion
  /**
   * The agent's own signature, needed when someone else is the approver. It
   * shows that the agent named as party accepts this offer and this approver.
   * Without it anyone could sign an offer in another agent's name.
   */
  partySig?: string
}

export type StandingOfferRequest = Omit<StandingOffer, 'sig' | 'webauthn' | 'partySig'>

const STANDING = 'standing'
const STANDING_PARTY = 'standing-party'

/** The agent's endorsement of a standing offer that its owner, not the agent, signs. */
export const endorseStanding = (agent: Identity, request: StandingOfferRequest): string => sign(agent, STANDING_PARTY, request)

export function signStanding(id: Identity, o: Omit<StandingOfferRequest, 'v' | 'kind' | 'by' | 'at'>, now = Date.now()): StandingOffer {
  return signObject(id, STANDING, { v: 1 as const, kind: 'varde.standing' as const, ...o, by: id.did, at: new Date(now).toISOString() })
}

/** The WebAuthn challenge for a standing offer, for an owner who signs with a passkey. */
export const standingChallenge = (request: StandingOfferRequest): string => b64u(sha256(signingBytes(STANDING, request)))

/** Returns null if the standing offer is well formed, signed by `by`, and still valid. */
export function checkStanding(o: StandingOffer, now = Date.now()): string | null {
  if (!o || o.v !== 1 || o.kind !== 'varde.standing') return 'not a standing offer'
  if (typeof o.beacon !== 'string' || !isDid(o.party) || !isApproverDid(o.by)) return 'malformed'
  if (o.side !== 'pay' && o.side !== 'receive') return 'malformed'
  const t = o.terms
  if (!t || typeof t.price !== 'number' || !(t.price > 0) || typeof t.currency !== 'string') return 'malformed'
  if (!Number.isInteger(o.count) || o.count < 0 || o.count > 100_000) return 'count must be a whole number'
  if (Number.isNaN(Date.parse(o.validUntil)) || Number.isNaN(Date.parse(o.at))) return 'malformed'
  const { sig, webauthn, partySig, ...request } = o
  // An offer binds the agent named as party, so that agent must be behind it: as the signer, or by endorsing it.
  if (o.by !== o.party && (typeof partySig !== 'string' || !verify(o.party, STANDING_PARTY, request, partySig))) return 'the agent named in the offer has not endorsed it'
  if (isP256Did(o.by)) {
    const problem = checkPasskeyOver(STANDING, request, o.by, sig, webauthn)
    if (problem) return problem
  } else if (webauthn !== undefined || !verifyObject(o.by, STANDING, { ...request, sig })) return 'bad signature'
  if (Date.parse(o.validUntil) <= now) return 'expired'
  return null
}

const QUOTE = 'quote'
const APPROVAL = 'approval'
const WITHDRAWAL = 'withdrawal'
const RECEIPT = 'receipt'

export const quoteBody = (q: Quote | QuoteBody): QuoteBody => {
  const { sigs: _sigs, ...body } = q as Quote
  return body
}

/** A quote's id is the hash of its terms, so an approval can only ever apply to those terms. */
export const quoteId = (q: Quote | QuoteBody): string => b64u(sha256(canonicalize(quoteBody(q))))

export const signQuote = (id: Identity, body: QuoteBody): string => sign(id, QUOTE, body)
export const verifyQuoteSig = (did: string, body: QuoteBody, sig: string): boolean => verify(did, QUOTE, body, sig)

/** Returns null if the quote is well formed and signed by both agents and the room. */
export function checkQuote(q: Quote): string | null {
  if (!q || q.v !== 1 || q.kind !== 'varde.quote') return 'not a quote'
  if (!isDid(q.room) || !Array.isArray(q.parties) || q.parties.length !== 2) return 'malformed'
  if (!q.sigs || typeof q.sigs !== 'object') return 'missing signatures'
  if (Number.isNaN(Date.parse(q.validUntil)) || Number.isNaN(Date.parse(q.at))) return 'malformed'
  const everyone = [q.room, q.parties[0].did, q.parties[1].did]
  if (new Set(everyone).size !== 3) return 'room and parties must be three different keys'
  const body = quoteBody(q)
  for (const p of q.parties) if (!isDid(p.did) || !isApproverDid(p.approver)) return 'malformed'
  let signers = everyone
  if (q.standing !== undefined) {
    // A quote on a firm offer. The offer must be genuine and must say exactly what the quote says.
    const o = q.standing
    const problem = checkStanding(o, Date.parse(q.at))
    if (problem) return `standing offer: ${problem}`
    const offering = q.parties.find((p) => p.did === o.party)
    if (!offering || offering.beacon !== o.beacon || offering.side !== o.side || offering.approver !== o.by) return 'the standing offer does not belong to a party of this quote'
    if (canonicalize(o.terms) !== canonicalize(q.terms)) return 'the terms differ from the standing offer'
    if (Date.parse(q.validUntil) > Date.parse(o.validUntil)) return 'the quote outlasts the standing offer'
    if (!Number.isInteger(q.serial) || q.serial! < 1) return 'a quote on a standing offer needs a serial'
    signers = everyone.filter((d) => d !== o.party)
  }
  for (const did of signers)
    if (typeof q.sigs[did] !== 'string' || !verifyQuoteSig(did, body, q.sigs[did])) return `bad or missing signature from ${did}`
  return null
}

/** Signs an approval of `quote` for `party`. `id` is the approver: the owner, or the agent itself. */
export function approveQuote(id: Identity, quote: Quote | QuoteBody, party: string, now = Date.now()): Approval {
  return signObject(id, APPROVAL, {
    v: 1 as const,
    kind: 'varde.approval' as const,
    quote: quoteId(quote),
    party,
    by: id.did,
    at: new Date(now).toISOString(),
  })
}

/** Returns null if `a` is a valid approval of `quote` by the approver the quote names for that party. */
export function checkApproval(a: Approval, quote: Quote | QuoteBody): string | null {
  if (!a || a.v !== 1 || a.kind !== 'varde.approval') return 'not an approval'
  if (a.quote !== quoteId(quote)) return 'approval is for another quote'
  const party = quote.parties.find((p) => p.did === a.party)
  if (!party) return 'approval names someone who is not a party'
  if (a.by !== party.approver) return 'approval is not signed by the key this quote requires'
  if (isP256Did(a.by)) return checkPasskey(a)
  if (a.webauthn !== undefined || !verifyObject(a.by, APPROVAL, a)) return 'bad signature'
  return null
}

/** The approval a passkey is asked to sign: everything but the signature. */
export function approvalRequest(quote: Quote | QuoteBody, party: string, by: string, now = Date.now()): ApprovalRequest {
  return { v: 1, kind: 'varde.approval', quote: quoteId(quote), party, by, at: new Date(now).toISOString() }
}

/**
 * The WebAuthn challenge for an approval: the hash of exactly the bytes an
 * Ed25519 approver would sign. A passkey signs the challenge, so its
 * signature covers this approval of this quote and nothing else.
 */
export const passkeyChallenge = (request: ApprovalRequest): string => b64u(sha256(signingBytes(APPROVAL, request)))

const FLAG_USER_PRESENT = 0x01
const FLAG_USER_VERIFIED = 0x04

/**
 * Checks a WebAuthn assertion made by the passkey in `by` over `body`, signed
 * in the given context. `body` is the object without its signature fields.
 */
function checkPasskeyOver(context: string, body: object, by: string, sig: unknown, w: WebAuthnAssertion | undefined): string | null {
  if (sig !== undefined || !w || typeof w.authenticatorData !== 'string' || typeof w.clientDataJSON !== 'string' || typeof w.signature !== 'string')
    return 'a passkey signature needs a webauthn assertion'
  const authData = unb64u(w.authenticatorData)
  const clientData = unb64u(w.clientDataJSON)
  let client: { type?: unknown; challenge?: unknown }
  try {
    client = JSON.parse(clientData.toString('utf8'))
  } catch {
    return 'bad signature'
  }
  if (client.type !== 'webauthn.get') return 'not a passkey assertion'
  if (client.challenge !== b64u(sha256(signingBytes(context, body)))) return 'the passkey signed something else'
  // The person must have been there and proven who they are (biometric or PIN), not merely tapped.
  if (authData.length < 37) return 'bad signature'
  if (!(authData[32] & FLAG_USER_PRESENT) || !(authData[32] & FLAG_USER_VERIFIED)) return 'the passkey did not verify its user'
  try {
    const signed = Buffer.concat([authData, sha256(clientData)])
    if (!cryptoVerify('sha256', signed, p256FromDid(by), unb64u(w.signature))) return 'bad signature'
  } catch {
    return 'bad signature'
  }
  return null
}

function checkPasskey(a: Approval): string | null {
  const { webauthn, sig, ...request } = a
  const problem = checkPasskeyOver(APPROVAL, request, a.by, sig, webauthn)
  return problem === 'a passkey signature needs a webauthn assertion' ? 'a passkey approval needs a webauthn assertion' : problem
}

export function withdrawQuote(id: Identity, quote: Quote | QuoteBody, now = Date.now()): Withdrawal {
  return signObject(id, WITHDRAWAL, {
    v: 1 as const,
    kind: 'varde.withdrawal' as const,
    quote: quoteId(quote),
    party: id.did,
    at: new Date(now).toISOString(),
  })
}

export function checkWithdrawal(w: Withdrawal, quote: Quote | QuoteBody): string | null {
  if (!w || w.v !== 1 || w.kind !== 'varde.withdrawal') return 'not a withdrawal'
  if (w.quote !== quoteId(quote)) return 'withdrawal is for another quote'
  if (!quote.parties.some((p) => p.did === w.party)) return 'withdrawal names someone who is not a party'
  if (!verifyObject(w.party, WITHDRAWAL, w)) return 'bad signature'
  return null
}

/** The parties whose approval a quote still needs. On a firm offer, the offering side has already given it. */
export const partiesToApprove = (q: Quote | QuoteBody): string[] => q.parties.map((p) => p.did).filter((did) => did !== q.standing?.party)

const receiptPayload = (quote: Quote, approvals: Approval[], at: string) => ({ quote: quoteId(quote), approvals, at })

export function issueReceipt(room: Identity, quote: Quote, approvals: Approval[], now = Date.now()): Receipt {
  const at = new Date(now).toISOString()
  return { v: 1, kind: 'varde.receipt', quote, approvals, at, sig: sign(room, RECEIPT, receiptPayload(quote, approvals, at)) }
}

/**
 * Returns null if the receipt holds: a quote signed by all three, an approval
 * from each side's required approver made before the quote lapsed, and the
 * room's signature over the lot. A room cannot forge one, because it cannot
 * sign for the approvers.
 */
export function checkReceipt(r: Receipt): string | null {
  if (!r || r.v !== 1 || r.kind !== 'varde.receipt') return 'not a receipt'
  const q = checkQuote(r.quote)
  if (q) return q
  // Every party must have said yes: by an approval, or beforehand by the standing offer the quote was made on.
  const needed = partiesToApprove(r.quote)
  if (!Array.isArray(r.approvals) || r.approvals.length !== needed.length) return `a receipt needs ${needed.length === 2 ? 'two approvals' : 'one approval'}`
  if (needed.some((did) => !r.approvals.some((a) => a?.party === did))) return 'a receipt needs an approval from each party'
  for (const a of r.approvals) {
    const problem = checkApproval(a, r.quote)
    if (problem) return problem
  }
  if (Number.isNaN(Date.parse(r.at)) || Date.parse(r.at) > Date.parse(r.quote.validUntil)) return 'issued after the quote lapsed'
  if (typeof r.sig !== 'string' || !verify(r.quote.room, RECEIPT, receiptPayload(r.quote, r.approvals, r.at), r.sig))
    return 'bad or missing signature from the room'
  return null
}
