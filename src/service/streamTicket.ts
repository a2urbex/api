import { randomBytes } from 'crypto'

// Tickets à usage unique pour les flux SSE (EventSource ne peut pas envoyer d'en-tête) :
// le JWT ne passe jamais dans une URL, seul un ticket valable 60 s y figure.
const TTL = 60_000
const tickets = new Map<string, { userId: number; email: string; tv: number; exp: number }>()

setInterval(() => {
  const now = Date.now()
  for (const [k, t] of tickets) if (t.exp < now) tickets.delete(k)
}, 60_000).unref?.()

export const issueTicket = (user: { id: number; email: string; tv?: number }) => {
  const ticket = randomBytes(32).toString('hex')
  tickets.set(ticket, { userId: user.id, email: user.email, tv: user.tv || 0, exp: Date.now() + TTL })
  return { ticket, expiresIn: TTL / 1000 }
}

/** Consomme le ticket (supprimé dès la lecture) ; null s'il est inconnu ou expiré. */
export const consumeTicket = (ticket: string | undefined) => {
  if (!ticket) return null
  const t = tickets.get(ticket)
  tickets.delete(ticket)
  if (!t || t.exp < Date.now()) return null
  return t
}
