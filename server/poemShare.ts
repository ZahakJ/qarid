/**
 * Shared قصيدة and بيت links, and the cards their previews show.
 *
 *   GET /p/<id>              the shell with that قصيدة's head (server/share.ts)
 *   GET /p/<id>/<n>          the shell with بيت n's head; the client opens the
 *                            قصيدة scrolled to that بيت (`#/poem/<id>?bayt=n`)
 *   GET /og/p/<id>.png       1200×630 card: the مطلع, the شاعر, the عنوان
 *   GET /og/p/<id>-<n>.png   the same card for بيت n
 *
 * The card is بيت اليوم's composition (server/og/dailyCard.ts) with the عنوان
 * where «بيت اليوم» stands and the length where the date stands.
 *
 * A card is a few tens of milliseconds of resvg on the one event loop, and the
 * corpus holds 3.4 million أبيات, so the image route is the one place a script
 * could make this box work hard by walking ids. Three bounds keep it cheap: a
 * per-IP bucket (a chat unfurls one card per link, a scraper wants thousands),
 * one global bucket over every IP, and an LRU of finished cards. Over either
 * bucket the route answers 429 and the page still unfurls with its text.
 */
import type { Context, Hono } from "hono"

import { UNTITLED } from "../shared/constants.ts"
import { formatAlbumContents, formatBaits } from "../shared/format.ts"
import { PublicPoemIdSchema } from "../shared/schema.ts"
import type { Config } from "./config.ts"
import type { Db } from "./db.ts"
import { CARD_H, CARD_W, initCardRenderer, renderDailyCard } from "./og/dailyCard.ts"
import { canonicalPublicId, decodeParam } from "./query.ts"
import { clientKey, createRateLimiter, type RateLimiter } from "./ratelimit.ts"
import { readableAlbum } from "./albumGame.ts"
import { escapeHtml, injectPoemHead, type PoemMeta } from "./share.ts"
import type { UsersDb } from "./users.ts"

type PoemRow = { id: number; title: string | null; n: number; poet: string | null }
type BaitRow = { sadr: string; ajuz: string | null }

/** Per IP: a burst of 20 cards, then one every 3 s. */
export const CARD_IP_LIMIT = { tokens: 20, windowMs: 60_000 }
/** Every IP together: 240 renders a minute is ~10% of one core at worst. */
export const CARD_GLOBAL_LIMIT = { tokens: 240, windowMs: 60_000 }
const CARD_CACHE_MAX = 256
/** A card changes only when the artefact does, and that is a redeploy. */
const CARD_CACHE = "public, max-age=604800"

function lookupPoem(db: Db, publicId: string): (PoemRow & { publicId: string }) | undefined {
  if (!PublicPoemIdSchema.safeParse(publicId).success) return undefined
  publicId = canonicalPublicId(db, publicId)
  const row = db
    .q(
      `SELECT p.id AS id, p.title AS title, p.bait_count AS n, po.name AS poet
         FROM poems p JOIN poets po ON po.id = p.poet_id
        WHERE p.public_id = ?`,
    )
    .get(publicId) as PoemRow | undefined
  return row === undefined ? undefined : { ...row, publicId }
}

function lookupBait(db: Db, poemId: number, position: number): BaitRow | undefined {
  return db.q("SELECT sadr, ajuz FROM baits WHERE poem_id = ? AND position = ?").get(poemId, position) as
    | BaitRow
    | undefined
}

/** `"7"` → 7; anything but a plain positive integer → null. */
function positionOf(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d{0,5}$/.test(raw)) return null
  return Number(raw)
}

function headingOf(row: PoemRow, matla: string): { heading: string; isMatla: boolean } {
  const title = (row.title ?? "").trim()
  const isMatla = title === "" || title === UNTITLED
  return { heading: isMatla ? matla : title, isMatla }
}

class Lru<V> {
  private map = new Map<string, V>()
  private readonly max: number
  constructor(max: number) {
    this.max = max
  }
  get(k: string): V | undefined {
    const v = this.map.get(k)
    if (v !== undefined) {
      this.map.delete(k)
      this.map.set(k, v)
    }
    return v
  }
  set(k: string, v: V): void {
    this.map.delete(k)
    this.map.set(k, v)
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!)
  }
}

export function mountPoemShare(app: Hono, db: Db | null, config: Config, shell: string): void {
  const origin = config.publicOrigin.replace(/\/+$/, "")

  const page = (c: Context, rawId: string | undefined, rawPos?: string) => {
    c.header("Cache-Control", "no-cache")
    // No corpus, a malformed id, an unknown one: the shell, unmodified. The
    // client router resolves a dead id to the home view, which is a better end
    // to a shared link than an error page.
    if (db === null) return c.html(shell)
    const publicId = decodeParam(rawId)
    const row = lookupPoem(db, publicId)
    if (row === undefined) return c.html(shell)
    const position = rawPos === undefined ? null : positionOf(rawPos)
    const first = lookupBait(db, row.id, 1)
    const bait = position !== null && position <= row.n ? lookupBait(db, row.id, position) : undefined
    const matla = (first?.sadr ?? "").trim()
    const { heading, isMatla } = headingOf(row, matla)
    const enc = encodeURIComponent(row.publicId)
    const meta: PoemMeta = {
      heading,
      isMatla,
      poet: (row.poet ?? "").trim(),
      count: Number(row.n) || 0,
      matla,
      url: bait ? `${origin}/p/${enc}/${position}` : `${origin}/p/${enc}`,
      image: bait ? `${origin}/og/p/${enc}-${position}.png` : `${origin}/og/p/${enc}.png`,
      verse: bait ? { sadr: bait.sadr.trim(), ajuz: bait.ajuz?.trim() || null, position: position! } : null,
    }
    return c.html(injectPoemHead(shell, meta))
  }

  app.get("/p/:publicId", (c) => page(c, c.req.param("publicId")))
  app.get("/p/:publicId/:n", (c) => page(c, c.req.param("publicId"), c.req.param("n")))

  const perIp: RateLimiter = createRateLimiter({ ...CARD_IP_LIMIT, keyOf: clientKey })
  const global: RateLimiter = createRateLimiter({ ...CARD_GLOBAL_LIMIT, keyOf: () => "*" })
  const cache = new Lru<Uint8Array>(CARD_CACHE_MAX)

  app.get("/og/p/:file", async (c) => {
    if (db === null) return c.json({ error: "corpus_unavailable" }, 503)
    const m = /^(.+?)(?:-([1-9]\d{0,5}))?\.png$/.exec(decodeParam(c.req.param("file")))
    const row = m ? lookupPoem(db, m[1]!) : undefined
    if (!m || row === undefined) return c.json({ error: "not_found" }, 404)
    const position = m[2] === undefined ? 1 : Number(m[2])
    if (position > row.n) return c.json({ error: "not_found" }, 404)
    const key = `${row.publicId}\u0000${position}`
    let png = cache.get(key)
    if (png === undefined) {
      // Cache hits are free; only a render spends tokens.
      if (!global.take("*").ok || !perIp.take(clientKey(c)).ok) {
        c.header("Retry-After", "30")
        return c.json({ error: "rate_limited" }, 429)
      }
      const bait = lookupBait(db, row.id, position)
      if (bait === undefined) return c.json({ error: "not_found" }, 404)
      const first = position === 1 ? bait : lookupBait(db, row.id, 1)
      const { heading, isMatla } = headingOf(row, (first?.sadr ?? "").trim())
      await initCardRenderer()
      png = renderDailyCard({
        // The corner: the length for the مطلع, «البيت n من m» for any other بيت.
        date: position === 1 ? formatBaits(row.n) : `البيت ${position} من ${row.n}`,
        label: isMatla ? "قصيدة" : heading,
        sadr: bait.sadr,
        ajuz: bait.ajuz,
        poet: row.poet,
      })
      cache.set(key, png)
    }
    c.header("Content-Type", "image/png")
    c.header("Cache-Control", CARD_CACHE)
    return c.body(png as Uint8Array<ArrayBuffer>)
  })
}

/**
 * `GET /diwan/<code>` — a shared ديوان, for the reason `/p/<id>` exists: the
 * app's `#/diwan/<code>` never reaches the server, so every ديوان unfurled as
 * the site's generic card. The gate is the API's own (`readableAlbum` with no
 * viewer): a private shelf gets the plain shell and says nothing about itself.
 */
export function mountDiwanShare(app: Hono, users: UsersDb | null, config: Config, shell: string): void {
  const origin = config.publicOrigin.replace(/\/+$/, "")
  app.get("/diwan/:code", (c) => {
    c.header("Cache-Control", "no-cache")
    const album = users ? readableAlbum(users, decodeParam(c.req.param("code")), null) : null
    if (album === null) return c.html(shell)
    const title = `ديوان «${album.title.trim()}» — قريض`
    const contents =
      album.poems + album.baits > 0 ? formatAlbumContents(album.poems, album.baits) : "لم يُوضع فيه شيءٌ بعد"
    const desc = [`جَمَعه ${album.ownerDisplayName.trim()} · ${contents}`, (album.description ?? "").trim()]
      .filter(Boolean)
      .join(" — ")
    const tags: Array<[string, string]> = [
      ["og:type", "website"],
      ["og:site_name", "قريض"],
      ["og:title", title],
      ["og:description", desc],
      ["og:url", `${origin}/diwan/${encodeURIComponent(album.code)}`],
      ["og:locale", "ar_AR"],
      ["og:image", `${origin}/icons/icon-512.png`],
    ]
    const lines = tags.map(([p, v]) => `<meta property="${escapeHtml(p)}" content="${escapeHtml(v)}" />`)
    lines.push(`<meta name="twitter:card" content="summary" />`)
    lines.push(`<meta name="description" content="${escapeHtml(desc)}" />`)
    // Unlisted means "whoever has the link", not "whoever searches".
    if (album.visibility !== "public") lines.push(`<meta name="robots" content="noindex" />`)
    let out = shell.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(title)}</title>`)
    out = out.replace(/\s*<meta\s+name="description"[^>]*>/i, "")
    return c.html(out.replace(/<\/head>/i, () => `    ${lines.join("\n    ")}\n  </head>`))
  })
}

/** og:/twitter: tags for the front page. */
export function injectSiteHead(shell: string, publicOrigin: string): string {
  const origin = publicOrigin.replace(/\/+$/, "")
  const tags: Array<[string, string]> = [
    ["og:type", "website"],
    ["og:site_name", "قريض"],
    ["og:title", "قريض — ديوان الشعر العربي ومساجلته"],
    ["og:description", "الشعر العربي من الجاهلية إلى اليوم: تقرؤه وتبحث فيه وتساجل به."],
    ["og:url", `${origin}/`],
    ["og:locale", "ar_AR"],
    ["og:image", `${origin}/icons/icon-512.png`],
  ]
  const lines = tags.map(([p, v]) => `<meta property="${escapeHtml(p)}" content="${escapeHtml(v)}" />`)
  lines.push(`<meta name="twitter:card" content="summary" />`)
  return shell.replace(/<\/head>/i, () => `    ${lines.join("\n    ")}\n  </head>`)
}

export { CARD_H, CARD_W }
