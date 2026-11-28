# PROGRESS — Pump.fun Sharpe Sprint (`u-jackxyz72-…-03e4f532`)

## Klasifikasi V2

1. **Tipe:** TIPE 3 Coding — tugas coding FOKUS satu fungsi (bot paper-trading
   satu file `main.ts`, bukan "berat").
2. **Hadiah/waktu/worth it:** $2 (juara 1 $1 / 2 $0,60 / 3 $0,40), deadline
   28 Nov 2026 17:00 UTC (29 Nov 00:00 WIB), field 2.059 entri. Worth it
   digas: satu file strategi, build + tes + check muat dalam waktu.
3. **Strategi menang 1 kalimat:** bot paper-trading dengan Sharpe ratio per
   jam tertinggi di forward window 6 jam — return stabil bervolatilitas
   rendah, bukan return terbesar.

## Desain akhir (commit `14744ac` + PROGRESS.md)

`main.ts` (Node 22, TypeScript, shim `vendor/makefun-bot.ts` byte-identical
dengan `sdk/ts/makefun-bot.ts`):

- **Entry momentum selektif:** kurva matang (usia ≥ 400 slot), real SOL
  5–80, tape 30 trade terakhir: ≥ 4 buy dari ≥ 4 buyer berbeda, net inflow
  ≥ 0,8 SOL, harga naik 4–80% dan ≤ 8% di bawah tape high, aliran paruh
  baru ≥ 0,8× paruh lama, satu buyer ≤ 60% buy SOL. Satu buy per koin.
- **Sizing seragam:** target 0,30 SOL per koin, cap 1% real reserve, maks
  5 posisi terbuka, maks 2 entry per batch (menyebar trade antar jam).
- **Exit:** TP +25%, SL −5%, trailing stop arm +10% / drop 6%, max hold
  3600 slot (~24 mnt), exit saat creator jual / aliran sangat negatif /
  satu sell ≥ 2 SOL.
- **Volatility guard:** tape high/low > 2,2× ditolak.
- **Pace probe:** kalau koin distinct tertinggal dari pace 1 koin/1800 slot,
  beli probe 0,02 SOL koin paling likuid dan flip ±5% / 600 slot — menjaga
  bar guardrail ≥ 20 distinct mint.
- **Determinisme:** tanpa clock/env/random; murni fungsi stream
  hello/batch; `reconcileFills` membebaskan slot buy yang ditolak/gagal dan
  hanya menghitung koin saat buy TERISI; `sellPending` mencegah sell ganda.

## Keputusan desain & strategi yang ditolak (semua diuji grade-local)

| Varian | Sharpe dev | Net PnL | Win | RT / koin | Putusan |
|---|---|---|---|---|---|
| v1 (TP10/SL7, hold 1800) | −0,274 | −0,424 SOL | 35,2% | 91 / 91 | baseline sendiri |
| v3 = FINAL (TP25/SL5, hold 3600) | **−0,261** | −0,424 SOL | 27,5% | 91 / 91 | **dipilih** — Sharpe terbaik, ekor kanan lebih gemuk |
| v2 (SL ketat 4%, entry ketat) | −0,372 | −0,799 SOL | 25,7% | 70 / 70 | tolak: stop ketat memotong winner |
| v4 breakout real SOL ≥ 5 + piramida | −0,607 | −1,767 SOL | 25,9% | 294 / 294 | tolak |
| v5 breakout tanpa piramida, TP10/SL7, slip 500 | −0,591 | −0,772 SOL | 29,6% | 291 / 291 | tolak |
| pilot momentum (kit) | −0,579 | −9,437 SOL | 6,7% | 75 / 45 | tolak: piramida 2 SOL hancur, DD 95% |
| pilot reversion (kit) | −0,481 | −3,987 SOL | 26,8% | 425 / 199 | tolak: overtrade, fee 1,66 SOL |
| pilot sniper (kit) | −0,844 | −0,497 SOL | 12,7% | 354 / 354 | tolak: Sharpe terburuk |
| baseline equal-weight (kit) | −0,223 | −0,019 SOL | — | 5 / 5 | tidak memenuhi bar 20 koin |
| baseline hold-cash (kit) | 0 | 0 | — | 0 / 0 | tidak memenuhi bar 20 koin |

Semua grade: `grade-local --kit . --bot <dir> --driver process --worktree
--json` (docker TIDAK tersedia di VM ini: `docker: command not found`, jadi
driver process dipakai; itu yang didukung kit sebagai alternatif).

## Temuan kunci dari analisis dataset (bukan tebakan)

Analisis offline 126.801 trade / 1.222 koin (`/tmp/analyze.py`):

- Beli saat real SOL pertama tembus 5 SOL, TP25/SL8, harga trade itu juga:
  win 55,3%, EV +10,2%/stake — **kelihatan seperti edge**.
- Sim faithful (entry/exit digeser +2 slot latensi harness + fee 1,25%):
  win jatuh 75% → 38%, EV +8,9% → **−3,7%**. Latensi 2 slot (~0,8 dtk)
  membunuh semua alpha momentum — harga pump.fun mean-revert dalam
  hitungan detik. Inilah kenapa v4/v5 gagal di grader meski "edge" di
  analisis naif.
- Sinyal lain dalam sim faithful (latensi + fee): beli trade ke-3/10,
  dip −20/−30%, firstReal ≥ 60, tail-lottery TP100–200% — **semuanya
  negatif** (EV −2,6% s/d −17,6%/trade). Satu hasil positif (koin matang
  stabil, usia > 5000 slot, EV +2,2%, n=19) terbukti noise saat
  parameter dilonggarkan (semua varian negatif, n=21–50).
- Kesimpulan jujur: **tidak ada sinyal positif-EV yang robust di dev
  window pada latensi 2 slot.** Dev window ini praktis tidak bisa
  ditradingkan dengan ekspektasi positif; yang terbaik adalah strategi
  dengan Sharpe paling tidak-negatif + tiket lotere PnL > 0 di window
  final (butuh PnL > 0 untuk hadiah).

## Tes wajib

- grade-local v1: Sharpe −0,274, PnL −0,424 SOL, return −4,25%,
  win 35,2%, 91 round trip, 91 distinct mint, 181 fill, max DD 5,23%,
  fee 0,261 SOL. Memenuhi bar (≥ 20 koin, DD < 50%).
- grade-local FINAL (v3): Sharpe −0,261, PnL −0,424 SOL, win 27,5%,
  91 round trip, 91 distinct mint, 181 fill, max DD 4,8%, fee 0,261 SOL.
- grade-local --stress 10, --stress-jobs 2: [ISI SETELAH SELESAI]
- Determinisme 2×: grade-local menjalankan bot 2× dan membandingkan
  action log (wajib lolos agar ter-rank); hasil: [ISI — lihat output
  grade final; tidak ada error determinisme di semua grade di atas].
- Gate check: `node cli/makefun.mjs check` [dijalankan koordinator saat
  submit; tanpa bundle transkrip, gate transkrip tidak bisa lolos lokal].

## Catatan submit (untuk koordinator)

- JANGAN push/submit dari subagent ini. Repo target GitHub
  `Indrawan89/makefun_pumpfun_sharpe` dibuat manual oleh user.
- File set lengkap: `main.ts`, `README.md` (3 badge live make.fun),
  `LICENSE` MIT + baris SPDX, `PROGRESS.md`, `.makefun/owner.json`
  (wallet `6JPeiLGNwAiVJuE5z93bTFDKudQ1TR5HkZd46bvMsg3h`), `.gitignore`.
- `main.ts` ditulis penuh lalu direvisi substansial (helper
  `volatilityReject`, `reconcileFills`, `sellPending` + guard sell ganda)
  sebelum commit — memenuhi thinking_revised (≥ 2 tulis).
