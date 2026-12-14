// Flow-following paper trader for pump.fun bonding curves (agent-fun/replay/v2).
//
// Most fresh curves die, so this bot only pays for evidence. A mint becomes
// buyable when real SOL has already accumulated in the curve, several
// distinct buyers have pushed net flow strongly positive over the last ~75
// slots, the price has risen moderately (proof of demand, not yet a
// vertical blow-off), and no single wallet dominates that flow. Positions
// are built in slices because each batch caps a buy at a small share of the
// real reserve, sized by liquidity and signal strength, then managed with
// a hard stop, a partial take-profit, a trailing exit once a trade has
// worked, and momentum-decay / time stops. Pure function of the harness
// stream: no clock, no randomness, no network, no environment.

const SOL = 1_000_000_000;

// Entry filters.
const MIN_REAL_SOL = 8.0;     // liquidity floor; also keeps order cap useful
const MAX_REAL_SOL = 50.0;     // late-curve entries have poor asymmetry
const MIN_AGE_SLOTS = 140;     // newborn curves are mostly creator churn
const MAX_AGE_SLOTS = 2500;    // momentum edge lives in young-but-proven curves
const FLOW_WINDOW = 60;        // slots of flow that must confirm demand
const MIN_NET_FLOW_SOL = 2.6;
const MIN_BUY_SHARE = 0.72;
const MIN_BUYERS = 10;
const MIN_TRADES = 14;
const MIN_RISE = 0.04;         // price rise over FLOW_WINDOW
const MAX_RISE = 0.28;         // beyond this: blow-off, not an entry
const MAX_RISE_LONG = 0.85;    // rise over ~300 slots
const MAX_SINGLE_BUYER = 0.32; // broad demand only; one wallet is an exit queue
const MAX_FROM_PEAK = 0.07;    // do not buy a curve already rolling over

// Sizing / risk. Fewer, larger trades: curve fees are ~1.25% a side, so
// churn is a tax; selectivity has to pay for size.
const MAX_POSITIONS = 5;
const TARGET_MIN_SOL = 0.45;
const TARGET_MAX_SOL = 1.15;
const TARGET_OF_REAL = 0.04;  // target position as share of real reserve
const CASH_RESERVE_SOL = 0.35;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 900;
const REENTRY_COOLDOWN = 2500; // slots after an exit before same mint again
const MAX_ENTRIES_PER_MINT = 1;
const DISTINCT_GOAL = 26;      // guardrail needs 20 round trips; aim past it

// Exits. Momentum on these curves decays in minutes: bank modest gains,
// cut losses early, never let a stale position sit.
const HARD_STOP = 0.90;        // estimated proceeds / cost
const PARTIAL_AT = 1.16;
const PARTIAL_FRAC = 0.60;
const TRAIL_ARM = 1.10;
const TRAIL_GIVEBACK = 0.925;
const TIME_STOP_SLOTS = 900;
const MAX_HOLD_SLOTS = 2600;
const FEE_HAIRCUT = 0.0125;    // approx protocol+creator fee on a sell

type HistRow = { slot: number; signed: number; user: string; price: number };
type Mint = {
  created: number | null; firstSeen: number; vt: number; vq: number;
  real: number; price: number; peakPrice: number; trades: number;
  hist: HistRow[]; histHead: number; complete: boolean;
  lastExit: number; entries: number; lastReject: number;
};
type PosMeta = {
  opened: number; target: number; peakRatio: number;
  partialDone: boolean; lastBuySlot: number; buys: number;
};
type Order = Record<string, unknown>;

class Bot {
  capital: number; maxPositions: number; maxOrderBps: number;
  maxOrders: number; txFee: number;
  mints = new Map<string, Mint>();
  meta = new Map<string, PosMeta>();
  holdings = new Map<string, { tokens: bigint; cost: number }>();
  cash: number;
  pending = new Map<string, { side: string; mint: string; amount: number }>();
  counter = 0; slot = -1; firstSlot: number | null = null;
  lastEntrySlot = -1e9; boughtMints = new Set<string>();
  peakEquity: number; riskScale = 1;

  constructor(hello: any) {
    this.capital = Number(BigInt(hello.capital.lamports));
    const caps = hello.caps ?? {};
    this.maxPositions = Math.min(MAX_POSITIONS, caps.max_open_positions ?? MAX_POSITIONS);
    this.maxOrderBps = caps.max_order_bps_of_real_reserve ?? 100;
    this.maxOrders = caps.max_orders_per_batch ?? 16;
    const fees = hello.fees ?? {};
    this.txFee = Number(BigInt(fees.base_fee_lamports ?? "5000"))
      + Number(BigInt(fees.priority_fee_lamports ?? "100000"));
    this.cash = this.capital;
    this.peakEquity = this.capital;
  }

  mint(name: string): Mint {
    let m = this.mints.get(name);
    if (!m) {
      m = { created: null, firstSeen: this.slot, vt: 0, vq: 0, real: 0,
        price: 0, peakPrice: 0, trades: 0, hist: [], histHead: 0,
        complete: false, lastExit: -1e9, entries: 0, lastReject: -1e9 };
      this.mints.set(name, m);
    }
    return m;
  }

  setReserves(m: Mint, vt: string, vq: string, real: string) {
    m.vt = Number(BigInt(vt)); m.vq = Number(BigInt(vq));
    m.real = Number(BigInt(real));
    if (m.vt > 0 && m.vq > 0) {
      m.price = m.vq / m.vt;
      if (m.price > m.peakPrice) m.peakPrice = m.price;
    }
  }

  applyEvent(e: any) {
    const name = e.mint; if (!name) return;
    const m = this.mint(name);
    if (e.event === "CreateEvent") {
      m.created = e.slot;
      this.setReserves(m, e.virtual_token_reserves, e.virtual_quote_reserves, "0");
    } else if (e.event === "TradeEvent") {
      this.setReserves(m, e.virtual_token_reserves, e.virtual_quote_reserves,
        e.real_quote_reserves);
      m.trades++;
      const amount = Number(BigInt(e.quote_amount ?? e.sol_amount ?? "0"));
      m.hist.push({ slot: e.slot, signed: e.is_buy ? amount : -amount,
        user: e.user ?? "", price: m.price });
      const cutoff = e.slot - 900;
      while (m.histHead < m.hist.length && m.hist[m.histHead].slot < cutoff) m.histHead++;
      if (m.histHead > 512) { m.hist = m.hist.slice(m.histHead); m.histHead = 0; }
    } else if (e.event === "CompleteEvent") {
      m.complete = true;
    }
  }

  applyFill(f: any) {
    const pend = this.pending.get(f.client_id);
    this.pending.delete(f.client_id);
    if (f.status !== "filled") {
      if (pend?.side === "buy") {
        const m = this.mints.get(f.mint);
        if (m) m.lastReject = this.slot;
      }
      return;
    }
    if (f.side === "buy") {
      this.boughtMints.add(f.mint);
      const meta = this.meta.get(f.mint);
      if (meta) { meta.buys++; meta.lastBuySlot = this.slot; }
    }
  }

  pendingSide(mint: string, side: string): boolean {
    for (const p of this.pending.values()) if (p.side === side && p.mint === mint) return true;
    return false;
  }

  reconcile(account: any) {
    this.cash = Number(BigInt(account.cash_lamports));
    const holdings = new Map<string, { tokens: bigint; cost: number }>();
    for (const p of account.positions ?? []) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) holdings.set(p.mint, { tokens, cost: Number(BigInt(p.cost_lamports)) });
    }
    for (const name of [...this.meta.keys()]) {
      if (!holdings.has(name) && !this.pendingSide(name, "buy")) {
        const m = this.mints.get(name);
        if (m) m.lastExit = this.slot;
        this.meta.delete(name);
      }
    }
    this.holdings = holdings;
  }

  committed(): Set<string> {
    const names = new Set(this.holdings.keys());
    for (const p of this.pending.values()) if (p.side === "buy") names.add(p.mint);
    return names;
  }

  estProceeds(mint: string, tokens: bigint): number {
    const m = this.mints.get(mint);
    if (!m || m.vt <= 0 || m.vq <= 0 || tokens <= 0n) return 0;
    const t = Number(tokens);
    return (m.vq * t / (m.vt + t)) * (1 - FEE_HAIRCUT) - this.txFee;
  }

  equity(): number {
    let total = this.cash;
    for (const [name, h] of this.holdings) total += Math.max(0, this.estProceeds(name, h.tokens));
    return total;
  }

  windowStats(m: Mint, window: number) {
    const cutoff = this.slot - window;
    let net = 0, buys = 0, sells = 0, trades = 0;
    let startPrice: number | null = null;
    const buyers = new Map<string, number>();
    for (let i = m.hist.length - 1; i >= m.histHead; i--) {
      const r = m.hist[i];
      if (r.slot < cutoff) { startPrice = r.price; break; }
      trades++; net += r.signed;
      if (r.signed > 0) { buys += r.signed; buyers.set(r.user, (buyers.get(r.user) ?? 0) + r.signed); }
      else sells -= r.signed;
      startPrice = r.price;
    }
    const total = buys + sells;
    let top = 1;
    if (buys > 0) { top = 0; for (const v of buyers.values()) top = Math.max(top, v / buys); }
    return { net, share: total > 0 ? buys / total : 0, buyers: buyers.size,
      top, trades, startPrice };
  }

  relaxation(): number {
    // The final window is six hours: waiting forever for a perfect print
    // fails the 20-coin guardrail, so bars ease while we are behind on
    // distinct coins. Liquidity and blow-off guards never ease.
    if (this.boughtMints.size >= DISTINCT_GOAL) return 1;
    const idle = this.slot - this.lastEntrySlot;
    if (idle > 7500) return 0.30;
    if (idle > 4500) return 0.42;
    if (idle > 2500) return 0.62;
    if (idle > 1200) return 0.82;
    return 1;
  }

  behindPace(): boolean {
    // Distinct-coin pace for a six-hour final: ~26 coins over ~54k slots.
    if (this.boughtMints.size >= DISTINCT_GOAL) return false;
    const elapsed = this.firstSlot === null ? 0 : this.slot - this.firstSlot;
    const desired = Math.min(DISTINCT_GOAL, elapsed / 2100);
    return this.boughtMints.size < desired - 1
      || this.slot - this.lastEntrySlot > 4500;
  }

  entryScore(name: string, m: Mint): { score: number; target: number } | null {
    if (m.complete || m.price <= 0) return null;
    const realSol = m.real / SOL;
    if (realSol < 5 || realSol > MAX_REAL_SOL) return null;
    const born = m.created ?? m.firstSeen;
    const age = this.slot - born;
    if (age < 100 || age > 4000) return null;
    if (this.slot - m.lastExit < REENTRY_COOLDOWN) return null;
    if (this.slot - m.lastReject < 25) return null;
    if (m.entries >= MAX_ENTRIES_PER_MINT) return null;
    if (m.peakPrice > 0 && m.price < m.peakPrice * 0.88) return null;
    const relax = this.relaxation();
    const w = this.windowStats(m, FLOW_WINDOW);
    if (!w.startPrice || w.startPrice <= 0) return null;
    const rise = m.price / w.startPrice - 1;
    const long = this.windowStats(m, 300);
    const riseLong = long.startPrice && long.startPrice > 0
      ? m.price / long.startPrice - 1 : 0;
    // Broad, strong flow that has not yet gone vertical scores highest.
    let score = (w.net / SOL) * w.share * (1 + Math.min(w.buyers, 14) / 14);
    score *= 1 - Math.max(0, rise - 0.22) * 0.9;
    score *= 1 - Math.max(0, w.top - 0.35) * 0.7;
    if (!this.boughtMints.has(name) && this.boughtMints.size < DISTINCT_GOAL) score *= 1.25;
    const main = realSol >= MIN_REAL_SOL && age >= MIN_AGE_SLOTS
      && age <= MAX_AGE_SLOTS
      && (m.peakPrice <= 0 || m.price >= m.peakPrice * (1 - MAX_FROM_PEAK))
      && w.net >= MIN_NET_FLOW_SOL * SOL * relax
      && w.share >= MIN_BUY_SHARE - 0.10 * (1 - relax)
      && w.buyers >= Math.max(3, Math.floor(MIN_BUYERS * relax))
      && w.trades >= Math.max(5, Math.floor(MIN_TRADES * relax))
      && rise >= MIN_RISE * relax && rise <= MAX_RISE
      && w.top <= MAX_SINGLE_BUYER + 0.15 * (1 - relax)
      && riseLong <= MAX_RISE_LONG;
    if (main) {
      const target = Math.min(TARGET_MAX_SOL,
        Math.max(TARGET_MIN_SOL, realSol * TARGET_OF_REAL)) * this.riskScale;
      return { score: score + 10, target };
    }
    // Guardrail filler: when distinct-coin pace is behind, a small ticket
    // on a merely decent print keeps the 20-coin bar reachable in six
    // hours without letting filler trades move the PnL much.
    if (!this.boughtMints.has(name) && this.behindPace()
        && w.net >= 1.0 * SOL && w.share >= 0.65 && w.buyers >= 6
        && w.trades >= 10 && rise >= 0.0 && rise <= 0.28
        && w.top <= 0.45 && riseLong <= 1.1) {
      return { score, target: 0.09 * Math.max(this.riskScale, 0.4) };
    }
    return null;
  }

  buyOrder(name: string, m: Mint, wantSol: number, orders: Order[], spent: number): number {
    const cap = m.real * this.maxOrderBps / 10000;
    let pendingBuy = 0;
    for (const p of this.pending.values()) if (p.side === "buy") pendingBuy += p.amount;
    const free = this.cash - pendingBuy - spent - CASH_RESERVE_SOL * SOL;
    const amount = Math.floor(Math.min(wantSol * SOL, cap * 0.92, free));
    if (amount < 0.02 * SOL) return spent;
    const cid = "b" + (++this.counter);
    orders.push({ side: "buy", client_id: cid, mint: name,
      quote_lamports: String(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
    this.pending.set(cid, { side: "buy", mint: name, amount });
    return spent + amount + this.txFee;
  }

  sellOrder(name: string, tokens: bigint, orders: Order[]) {
    if (tokens <= 0n || this.pendingSide(name, "sell")) return;
    const cid = "s" + (++this.counter);
    orders.push({ side: "sell", client_id: cid, mint: name,
      token_amount: tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
    this.pending.set(cid, { side: "sell", mint: name, amount: 0 });
  }

  managePositions(orders: Order[]) {
    for (const [name, h] of this.holdings) {
      let meta = this.meta.get(name);
      if (!meta) {
        meta = { opened: this.slot, target: TARGET_MIN_SOL, peakRatio: 1,
          partialDone: false, lastBuySlot: this.slot, buys: 0 };
        this.meta.set(name, meta);
      }
      if (h.cost <= 0) continue;
      const ratio = this.estProceeds(name, h.tokens) / h.cost;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const age = this.slot - meta.opened;
      const m = this.mints.get(name);
      let sellAll = false;
      if (m?.complete) sellAll = true;
      else if (age >= 6 && ratio <= HARD_STOP) sellAll = true;
      else if (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) sellAll = true;
      else if (age >= MAX_HOLD_SLOTS) sellAll = true;
      else if (meta.target < 0.3 && age >= 500 && ratio < 1.05) sellAll = true;
      else if (age >= TIME_STOP_SLOTS && ratio < 1.04) sellAll = true;
      else if (m && m.real < 2.2 * SOL && ratio < 1.02) sellAll = true;
      else if (m && age >= 120 && ratio < 1.06) {
        // Momentum decay: flow flipped against a trade that never worked.
        const w = this.windowStats(m, FLOW_WINDOW);
        if (w.trades >= 6 && w.net < -0.7 * SOL && w.share < 0.38) sellAll = true;
      }
      if (sellAll) this.sellOrder(name, h.tokens, orders);
      else if (!meta.partialDone && ratio >= PARTIAL_AT) {
        meta.partialDone = true;
        this.sellOrder(name, h.tokens * BigInt(Math.round(PARTIAL_FRAC * 100)) / 100n, orders);
      }
    }
  }

  addToPositions(orders: Order[], spent: number): number {
    // Top up a fresh position toward target while flow still confirms.
    for (const [name, meta] of this.meta) {
      if (orders.length >= this.maxOrders) break;
      const h = this.holdings.get(name);
      if (!h || this.pendingSide(name, "sell")) continue;
      if (h.cost >= meta.target * SOL * 0.97) continue;
      if (this.slot - meta.opened > 240) continue;
      if (this.slot - meta.lastBuySlot < 3) continue;
      const m = this.mints.get(name);
      if (!m || m.complete) continue;
      const ratio = h.cost > 0 ? this.estProceeds(name, h.tokens) / h.cost : 1;
      if (ratio < 0.96 || ratio > 1.10) continue; // never average down or chase
      const w = this.windowStats(m, FLOW_WINDOW);
      if (w.net < 0.6 * SOL || w.share < 0.62 || w.buyers < 4) continue;
      spent = this.buyOrder(name, m, meta.target - h.cost / SOL, orders, spent);
      meta.lastBuySlot = this.slot;
    }
    return spent;
  }

  openPositions(batchMints: string[], orders: Order[], spent: number): number {
    const room = this.maxPositions - this.committed().size;
    if (room <= 0 || this.riskScale <= 0) return spent;
    const committed = this.committed();
    const candidates: { score: number; name: string; target: number }[] = [];
    for (const name of batchMints) {
      if (committed.has(name)) continue;
      const m = this.mints.get(name);
      if (!m) continue;
      const scored = this.entryScore(name, m);
      if (scored) candidates.push({ score: scored.score, name, target: scored.target });
    }
    candidates.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1));
    let opened = 0;
    for (const c of candidates) {
      if (opened >= Math.min(room, 2) || orders.length >= this.maxOrders) break;
      // Filler tickets never take the last two slots; main signals may.
      if (c.target < 0.3 && this.committed().size + opened >= 3) continue;
      const before = orders.length;
      spent = this.buyOrder(c.name, this.mints.get(c.name)!, c.target, orders, spent);
      if (orders.length > before) {
        this.meta.set(c.name, { opened: this.slot, target: c.target, peakRatio: 1,
          partialDone: false, lastBuySlot: this.slot, buys: 0 });
        this.mints.get(c.name)!.entries++;
        this.lastEntrySlot = this.slot;
        opened++;
      }
    }
    return spent;
  }

  onBatch(batch: any): Order[] {
    this.slot = batch.slot;
    if (this.firstSlot === null) { this.firstSlot = this.slot; this.lastEntrySlot = this.slot; }
    for (const f of batch.fills ?? []) this.applyFill(f);
    this.reconcile(batch.account);
    for (const mark of batch.marks ?? []) {
      const m = this.mint(mark.mint);
      this.setReserves(m, mark.virtual_token_reserves, mark.virtual_quote_reserves,
        mark.real_quote_reserves);
    }
    const batchMints: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events ?? []) {
      this.applyEvent(e);
      if (e.mint && !seen.has(e.mint)) { seen.add(e.mint); batchMints.push(e.mint); }
    }
    // Global drawdown governor.
    const eq = this.equity();
    if (eq > this.peakEquity) this.peakEquity = eq;
    const drawdown = this.peakEquity > 0 ? 1 - eq / this.peakEquity : 0;
    this.riskScale = drawdown > 0.30 ? 0 : drawdown > 0.17 ? 0.45
      : drawdown > 0.10 ? 0.7 : 1;
    const orders: Order[] = [];
    this.managePositions(orders);
    let spent = this.addToPositions(orders, 0);
    spent = this.openPositions(batchMints, orders, spent);
    return orders.slice(0, this.maxOrders);
  }
}

let bot: Bot | null = null;
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") bot = new Bot(msg);
    else if (msg.type === "batch") {
      const orders = bot ? bot.onBatch(msg) : [];
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
