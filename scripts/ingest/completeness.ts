/**
 * completeness — does the artefact hold every قصيدة and every شطر of the source?
 *
 *   node scripts/ingest/completeness.ts <artefact.db> data/raw/*.parquet [--json out.json]
 *
 * The comparison is by TEXT, not by row: every source row is transformed the
 * way the ingest transforms it, its hemistichs are normalised (`normalizeArabic`)
 * and hashed, and the artefact's أبيات are hashed the same way under the same
 * شاعر. A source row is then
 *
 *   - kept        it is the dedup winner of its (شاعر, مطلع) key; its شطر count
 *                 is compared with the artefact's to catch truncation;
 *   - folded      it lost dedup and ≥ 95% of its شطور are in the artefact under
 *                 the same شاعر (a copy of a قصيدة we already hold);
 *   - partial     it lost dedup and 50–95% of its شطور are there;
 *   - lost        it lost dedup and < 50% are there: a DIFFERENT قصيدة that
 *                 shares its first شطر with another one by the same شاعر;
 *   - empty       no verse survives `cleanText`.
 *
 * It prints the totals, the per-شاعر gaps worst first, and with `--json` writes
 * everything to a file for docs/completeness.md.
 */
import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"

import { cleanText, fnv1a32, normalizeArabic } from "../../shared/arabic.ts"
import { readRecords } from "./readers.ts"
import { dedupCandidateOf, pickDedupWinner, stripMeterLabel, transformPoem, type DedupCandidate } from "./transform.ts"

interface Row {
  at: number
  nameKey: string
  name: string
  key: string
  title: string
  url: string | null
  hemis: Uint32Array
  cand: DedupCandidate
}

const hashOf = (s: string): number => fnv1a32(normalizeArabic(s))

function fmt(n: number): string {
  return n.toLocaleString("en")
}

export async function audit(dbPath: string, sources: readonly string[]) {
  // ── the source ──────────────────────────────────────────────────────────
  const rows: Row[] = []
  let ordinal = -1
  let empty = 0
  let rawHemis = 0
  let cleanedAway = 0
  for (const src of sources) {
    for await (const raw of readRecords(src)) {
      ordinal++
      rawHemis += raw.verses.length
      const poem = transformPoem(raw)
      if (poem === null) {
        empty++
        cleanedAway += raw.verses.length
        continue
      }
      const hemis: number[] = []
      // the same verses the ingest reads: a metre label is not a شطر
      for (const v of stripMeterLabel(raw).verses) {
        const c = cleanText(v)
        if (c === "") {
          if (v.trim() !== "") cleanedAway++
          continue
        }
        hemis.push(hashOf(c))
      }
      rows.push({
        at: ordinal,
        nameKey: poem.poet.nameKey,
        name: poem.poet.name,
        key: poem.dedupKey,
        title: poem.title,
        url: poem.url,
        hemis: Uint32Array.from(hemis),
        cand: dedupCandidateOf(raw, ordinal),
      })
    }
  }
  const groups = new Map<string, Row[]>()
  for (const r of rows) {
    const g = groups.get(r.key)
    if (g === undefined) groups.set(r.key, [r])
    else g.push(r)
  }
  const winnerAt = new Map<string, number>()
  for (const [k, g] of groups) winnerAt.set(k, pickDedupWinner(g.map((r) => r.cand)))

  // ── the artefact ────────────────────────────────────────────────────────
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const poetText = new Map<string, Set<number>>()
  const poemByKey = new Map<string, { id: number; publicId: string; baits: number; hemis: number }>()
  const livePoets = new Map<string, { name: string; poems: number }>()
  for (const p of db.prepare("SELECT name_key AS k, name, poem_count AS n FROM poets").all() as Array<{
    k: string
    name: string
    n: number
  }>) {
    livePoets.set(p.k, { name: p.name, poems: p.n })
  }
  for (const p of db
    .prepare("SELECT p.id, p.public_id AS publicId, p.dedup_key AS k, p.bait_count AS baits FROM poems p")
    .all() as Array<{ id: number; publicId: string; k: string; baits: number }>) {
    poemByKey.set(p.k, { id: p.id, publicId: p.publicId, baits: p.baits, hemis: 0 })
  }
  const it = db
    .prepare(
      "SELECT po.name_key AS k, p.dedup_key AS dk, b.sadr, b.ajuz FROM baits b JOIN poems p ON p.id = b.poem_id JOIN poets po ON po.id = p.poet_id",
    )
    .iterate() as Iterable<{ k: string; dk: string; sadr: string; ajuz: string | null }>
  let liveHemis = 0
  for (const b of it) {
    let set = poetText.get(b.k)
    if (set === undefined) poetText.set(b.k, (set = new Set()))
    set.add(hashOf(b.sadr))
    liveHemis++
    const pm = poemByKey.get(b.dk)!
    pm.hemis++
    if (b.ajuz !== null) {
      set.add(hashOf(b.ajuz))
      liveHemis++
      pm.hemis++
    }
  }
  const counts = db.prepare("SELECT value FROM meta WHERE key = 'counts_json'").get() as { value: string }
  const buildId = (db.prepare("SELECT value FROM meta WHERE key = 'build_id'").get() as { value: string }).value
  db.close()

  // ── classify ────────────────────────────────────────────────────────────
  type Cls = "kept" | "folded" | "partial" | "lost"
  const tally: Record<Cls, { rows: number; hemis: number; missingHemis: number }> = {
    kept: { rows: 0, hemis: 0, missingHemis: 0 },
    folded: { rows: 0, hemis: 0, missingHemis: 0 },
    partial: { rows: 0, hemis: 0, missingHemis: 0 },
    lost: { rows: 0, hemis: 0, missingHemis: 0 },
  }
  const truncated: Array<{ name: string; title: string; source: number; live: number; publicId: string }> = []
  const keptAbsent: Array<{ name: string; title: string }> = []
  const lostRows: Array<{ at: number; key: string; name: string; title: string; hemis: number; coverage: number; url: string | null }> =
    []
  const perPoet = new Map<
    string,
    { name: string; rows: number; kept: number; lost: number; partial: number; srcText: Set<number>; missing: number }
  >()

  for (const r of rows) {
    let pp = perPoet.get(r.nameKey)
    if (pp === undefined)
      perPoet.set(
        r.nameKey,
        (pp = { name: r.name, rows: 0, kept: 0, lost: 0, partial: 0, srcText: new Set(), missing: 0 }),
      )
    pp.rows++
    for (const h of r.hemis) pp.srcText.add(h)
    const have = poetText.get(r.nameKey)
    let inLive = 0
    for (const h of r.hemis) if (have?.has(h)) inLive++
    const coverage = r.hemis.length === 0 ? 1 : inLive / r.hemis.length
    let cls: Cls
    if (winnerAt.get(r.key) === r.at) {
      cls = "kept"
      pp.kept++
      const live = poemByKey.get(r.key)
      if (live === undefined) keptAbsent.push({ name: r.name, title: r.title })
      else if (live.hemis < r.hemis.length)
        truncated.push({ name: r.name, title: r.title, source: r.hemis.length, live: live.hemis, publicId: live.publicId })
    } else if (coverage >= 0.95) cls = "folded"
    else if (coverage >= 0.5) {
      cls = "partial"
      pp.partial++
    } else {
      cls = "lost"
      pp.lost++
      lostRows.push({ at: r.at, key: r.key, name: r.name, title: r.title, hemis: r.hemis.length, coverage, url: r.url })
    }
    tally[cls].rows++
    tally[cls].hemis += r.hemis.length
    tally[cls].missingHemis += r.hemis.length - inLive
  }

  const poetGaps: Array<{
    name: string
    rows: number
    livePoems: number
    lost: number
    partial: number
    srcHemis: number
    missingHemis: number
  }> = []
  let missingPoets = 0
  let srcDistinct = 0
  let missingDistinct = 0
  for (const [k, pp] of perPoet) {
    const have = poetText.get(k)
    if (!livePoets.has(k)) missingPoets++
    for (const h of pp.srcText) if (!have?.has(h)) pp.missing++
    srcDistinct += pp.srcText.size
    missingDistinct += pp.missing
    if (pp.missing > 0 || pp.lost > 0)
      poetGaps.push({
        name: pp.name,
        rows: pp.rows,
        livePoems: livePoets.get(k)?.poems ?? 0,
        lost: pp.lost,
        partial: pp.partial,
        srcHemis: pp.srcText.size,
        missingHemis: pp.missing,
      })
  }
  poetGaps.sort((a, b) => b.missingHemis - a.missingHemis)
  lostRows.sort((a, b) => b.hemis - a.hemis)
  truncated.sort((a, b) => b.source - b.live - (a.source - a.live))

  return {
    artefact: { path: dbPath, buildId, counts: JSON.parse(counts.value) as Record<string, number>, liveHemis },
    source: {
      rows: ordinal + 1,
      emptyRows: empty,
      rawHemis,
      hemisCleanedAway: cleanedAway,
      nonEmptyRows: rows.length,
      distinctKeys: groups.size,
      poets: perPoet.size,
      distinctHemisPerPoet: srcDistinct,
    },
    tally,
    missingPoets,
    missingDistinctHemis: missingDistinct,
    keptAbsent,
    truncated,
    lostRows,
    poetGaps,
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let jsonOut: string | null = null
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") jsonOut = argv[++i] ?? null
    else rest.push(argv[i]!)
  }
  const [dbPath, ...sources] = rest
  if (dbPath === undefined || sources.length === 0) {
    console.error("usage: node scripts/ingest/completeness.ts <artefact.db> <src.parquet...> [--json out.json]")
    process.exitCode = 1
    return
  }
  const r = await audit(dbPath, sources)
  console.log(`artefact ${r.artefact.buildId}: ${JSON.stringify(r.artefact.counts)} · ${fmt(r.artefact.liveHemis)} شطر`)
  console.log(
    `source: ${fmt(r.source.rows)} rows · ${fmt(r.source.emptyRows)} empty · ${fmt(r.source.distinctKeys)} keys · ${fmt(r.source.poets)} poets · ${fmt(r.source.rawHemis)} raw شطر (${fmt(r.source.hemisCleanedAway)} cleaned away)`,
  )
  for (const [k, v] of Object.entries(r.tally))
    console.log(`  ${k.padEnd(8)} ${fmt(v.rows).padStart(8)} rows · ${fmt(v.hemis).padStart(10)} شطر · ${fmt(v.missingHemis)} not in artefact`)
  console.log(`poets missing: ${r.missingPoets} · distinct شطر missing (per شاعر): ${fmt(r.missingDistinctHemis)} of ${fmt(r.source.distinctHemisPerPoet)}`)
  console.log(`kept but absent: ${r.keptAbsent.length} · truncated: ${r.truncated.length}`)
  for (const l of r.lostRows.slice(0, 15)) console.log(`  lost ${l.name} — ${l.title} (${l.hemis} شطر, ${(l.coverage * 100).toFixed(0)}%)`)
  if (jsonOut !== null) fs.writeFileSync(jsonOut, JSON.stringify(r, null, 1))
}

if (import.meta.filename === process.argv[1]) await main()

