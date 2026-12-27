# Is every قصيدة of the source in قريض?

The source is `arbml/ashaar` at revision `9b5e723d` (two parquet shards,
254,630 rows, 7,714,858 raw hemistichs). Every number below comes from
`scripts/ingest/completeness.ts`, which transforms each source row the way the
ingest does, normalises and hashes its شطور, and looks for them in the artefact
under the same شاعر. It compares text, not rows. A source row is either *kept*
(the copy the artefact serves), *folded* (≥ 95% of its شطور are in the
artefact: a second copy of a قصيدة we hold), *partial* (50–95%: another
reading of one we hold), or *lost* (under 50%: a different قصيدة that is
missing).

## Before (artefact `d1a38337`, served until 2026-12-27)

| | rows | شطور | شطور not in the artefact |
|---|---:|---:|---:|
| kept | 238,733 | 6,719,781 | 0 |
| folded | 5,382 | 507,427 | 4,169 |
| partial | 8,981 | 344,449 | 65,070 |
| **lost** | **1,528** | **54,845** | **43,082** |
| empty (no Arabic text) | 6 | | |

No شاعر was missing and no kept قصيدة was truncated. Distinct شطور missing,
counted per شاعر: 103,760 of 6,579,986. The 1,528 lost rows had two causes.

1. **A metre name read as the مطلع.** 513 rows, 507 of them from adab.com,
   carry the بحر as their first verse («الطويل», «مجزوء الرمل») with the metre
   column empty. The ingest took it for the صدر of بيت 1. That paired every
   بيت of the قصيدة one شطر off, and it made the dedup key «شاعر|الطويل».
   As a result all of one شاعر's طويليات on that host collapsed into ONE
   قصيدة. محمد حسن أبو المحاسن had 267 source rows and 20 قصائد on the site,
   with 247 lost, and أبو الفرج الأصبهاني, أبو بكر الخوارزمي and أبو الهندي
   lost the same way.
2. **Two قصائد on one مطلع.** The dedup key is (شاعر, first شطر), on purpose:
   the eight source hosts title the same قصيدة differently. But a group
   sharing a key is not always one قصيدة. Section headings that open several
   pieces («السؤال», «مقاطع», «اليوميات», «تقدمة»), formulaic openings
   («صلاة وتسليم على المصطفى…»), and different poems that happen to open
   alike all kept only the longest member. عبد الله بن علي الخليلي lost 40
   such قصائد, البحتري 48, أبو العلاء المعري 74, علي محمود طه 47 and
   محمود درويش 30.

## The fix

- `stripMeterLabel` (scripts/ingest/transform.ts) takes the label off and puts
  it in the metre column when that column is empty. It applies only to a verse
  of at most three words that names a metre.
- `clusterGroup` splits a key's group into the قصائد it really holds. The group's
  winner is chosen as before. Rows sharing at least half their شطور with it, in
  either direction, are copies and fold into it. The rest form the next قصيدة,
  stored under the key with a `#2`, `#3`… suffix, so every existing key is
  unchanged.
- `build --keep-ids OLD.db` keeps links working through the rebuild. A link to
  a non-aldiwan قصيدة is `/p/q<id>`, and saved أبيات are `<id>:<position>`.
  Every قصيدة the old artefact held is matched by dedup key, then by source url,
  and gets its old id and public id back. New قصائد are numbered after the old
  maximum. An old public id that nothing took (48, nearly all old «شاعر|الطويل» blobs) is
  listed in `public_id_aliases`. The alias points at the قصيدة that now holds
  its source row, and the server resolves it.

## After (artefact `dc159dce`)

| | rows | شطور | شطور not in the artefact |
|---|---:|---:|---:|
| kept | 238,981 | 6,726,658 | 0 |
| folded | 6,770 | 558,397 | 4,194 |
| partial | 8,865 | 340,394 | 63,756 |
| **lost** | **8** | **542** | **306** |

The artefact grows from 238,733 to **240,330 قصائد** (+1,597) and from
3,369,701 to **3,397,285 أبيات**. 238,685 قصائد kept their ids, 1,645 were
appended, and all 48 retired public ids resolve through an alias. Distinct
شطور missing per شاعر fell from 103,760 to 63,310. Album anchors still resolve.
The 38 قصائد whose أبيات were paired one off now read correctly. Their old
mispaired بيت hashes (1,601) are gone, and no shelf held one.

## What is still not there, and why

- **Partial rows (63,756 شطور).** These are other readings of قصائد the site
  holds: a word changed, a hemistich reordered, a spelling. The site serves one
  reading per قصيدة, so these are not missing poems. A variant-readings view
  would be a feature, not a repair.
- **8 lost rows (306 شطور).** Copies that share about 35–49% of their شطور with
  the copy that won, such as إبراهيم ناجي's «جلست يومًا حين حلّ المساء» (two
  hosts) and البرعي's «بمحمدٍ خطرُ المحامدِ يعظمُ». They read as abridged or
  reordered versions and stay folded.
- **Folded rows (4,194 شطور).** The شطور by which a second copy differs from the
  one served.
- **Empty rows.** 6 rows hold no Arabic text at all.
- **Nothing is missing from the source itself** that a new download would
  supply. The pinned revision is the newest one this code was audited against.
  `ingest:fetch` verifies it by sha256. A newer upstream revision would be a new
  audit, not a backfill.

Reproduce:

```
node scripts/ingest/index.ts build --keep-ids data/qarid.db data/raw/train-0000{0,1}-of-00002.parquet /tmp/qarid-new.db
node scripts/ingest/completeness.ts /tmp/qarid-new.db data/raw/*.parquet
```
